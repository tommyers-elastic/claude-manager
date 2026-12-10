// Opens terminals for resume / fork / attach, and focuses existing ones.
//
// Safety: the client only ever sends a session id and an action. Directory and
// command are resolved here from indexed data (the command by the row's
// provider, see providers/), every value is validated and shell-quoted, and
// AppleScript receives the command as argv (never spliced into script
// source). A live session is never plainly resumed: two writers on one
// transcript lose messages. The exception is a tool whose windows are clients
// of one writer process (Provider.multiClient, opencode's background service).

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import type { AppConfig, LaunchAction, LaunchResult, SessionRow } from '../shared/types.ts'
import { pidAlive, ttyOf } from './live.ts'
import { type Provider, providerFor, providerOf } from './providers/index.ts'
import type { LiveEntry } from './providers/types.ts'
import { SAFE_PATH } from './shell.ts'

export { SAFE_PATH }

const ITERM_OPEN = `
on run argv
  set cmd to item 1 of argv
  tell application "iTerm"
    activate
    set w to (create window with default profile)
    tell current session of w to write text cmd
  end tell
  return "ok"
end run`

const TERMINAL_OPEN = `
on run argv
  tell application "Terminal"
    activate
    do script (item 1 of argv)
  end tell
  return "ok"
end run`

const ITERM_FOCUS = `
on run argv
  set target to item 1 of argv
  tell application "iTerm"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if tty of s is target then
            select w
            tell t to select
            tell s to select
            activate
            return "found"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  return "notfound"
end run`

const TERMINAL_FOCUS = `
on run argv
  set target to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is target then
          set selected of t to true
          set index of w to 1
          activate
          return "found"
        end if
      end repeat
    end repeat
  end tell
  return "notfound"
end run`

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

function exec(cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000 }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') }))
  })
}

/**
 * If `tty` belongs to a tmux pane, select that pane and return the tty of a
 * tmux client showing it (the real terminal to raise). Null when tmux isn't
 * installed or the session isn't in tmux. Targets are pane ids (%N) from tmux
 * itself, passed as argv.
 */
async function tmuxFocus(tty: string): Promise<{ pane: string; clientTty: string | null } | null> {
  const panes = await exec('tmux', ['list-panes', '-a', '-F', '#{pane_tty} #{pane_id} #{session_name}'])
  if (!panes.ok) return null
  const hit = panes.out.split('\n').map((l) => l.split(' ')).find(([t]) => t === tty)
  const pane = hit?.[1]
  if (!pane || !/^%\d+$/.test(pane)) return null
  await exec('tmux', ['select-window', '-t', pane])
  await exec('tmux', ['select-pane', '-t', pane])
  const clients = await exec('tmux', ['list-clients', '-F', '#{client_tty} #{session_name}'])
  const session = hit.slice(2).join(' ')
  const lines = clients.ok ? clients.out.split('\n').filter(Boolean).map((l) => l.split(' ')) : []
  let client = lines.find(([, ...name]) => name.join(' ') === session)?.[0] ?? null
  if (!client && lines[0]?.[0]) {
    // Attached elsewhere only: bring the pane's session to the first client.
    client = lines[0][0]
    await exec('tmux', ['switch-client', '-c', client, '-t', pane])
  }
  return { pane, clientTty: client && client.startsWith('/dev/') ? client : null }
}

/**
 * Environment for processes that end up opening a terminal. If this app was
 * itself started from inside a Claude Code session, its environment carries
 * that session's markers (CLAUDE_CODE_CHILD_SESSION makes a new `claude` turn
 * transcript saving off; the messaging token and socket are that session's
 * own). Drop them so a window we open starts clean. User settings such as
 * CLAUDE_CONFIG_DIR stay.
 */
const SESSION_ENV = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(CHILD_.*|SESSION.*|MESSAGING_.*|ENTRYPOINT|EXECPATH))$/
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !SESSION_ENV.test(k)))
}

function osascript(script: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script, ...args], { timeout: 15_000, env: cleanEnv() }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (String(stdout).trim() || String(stderr).trim() || String(err?.message ?? '')).slice(0, 400) })
    })
  })
}

/**
 * The command to type into a terminal, or null when it can't be built safely.
 * The id goes into it unquoted, so it must be a well-formed id of the row's own
 * provider before that provider is asked.
 */
export function buildCommand(row: SessionRow, action: LaunchAction, defaultRoot: string): string | null {
  const p = providerOf(row.sessionId) === row.provider ? providerFor(row.provider) : null
  return p ? p.command(row, action, defaultRoot) : null
}

/**
 * Could another process still be writing this transcript? The tool registers
 * every running session (Claude: pid file, listed by `claude agents`), so its
 * live list is the evidence: a live pid, a background session still working,
 * or an entry the tool reports as active. Any doubt counts as yes. File timestamps aren't
 * used: a session that has exited can't write, however recently it did.
 */
async function stillLive(row: SessionRow, provider: Provider, roots: string[]): Promise<string | null> {
  if (row.pid && pidAlive(row.pid)) return `it is running (pid ${row.pid})`
  if (row.bgState === 'working' || row.bgState === 'blocked') return 'it is a background session that is still running'
  try {
    const why = liveReason(await provider.poll(roots), row.sessionId, provider.name)
    if (why) return why
  } catch {
    if (row.liveStatus !== null) return 'it was last seen live and that can\'t be re-checked'
  }
  return null
}

/**
 * Why the live entries say this session is running, or null. Several config
 * roots can each list the same id (one stale, one live), so every match is
 * checked: any live one counts.
 */
export function liveReason(entries: LiveEntry[], sessionId: string, name: string, alive = pidAlive): string | null {
  for (const e of entries) {
    if (e.sessionId !== sessionId) continue
    if (e.pid && alive(e.pid)) return `it is running (pid ${e.pid})`
    if (e.status !== null || e.bgState === 'working' || e.bgState === 'blocked') return `${name} reports it as active`
  }
  return null
}

export async function launch(row: SessionRow, action: LaunchAction, config: AppConfig, roots: string[]): Promise<LaunchResult> {
  const provider = providerFor(row.provider)
  if (!provider) return { provider: row.provider, ok: false, message: 'Sessions of this kind can\'t be opened yet.', command: '' }
  if (!provider.actions.has(action)) {
    const command = buildCommand(row, 'resume', roots[0]) ?? provider.displayCommand({ ...row, cwd: null })
    return { provider: row.provider, ok: false, message: `${upperFirst(action)} isn't available for ${provider.name} sessions.`, command }
  }
  return { provider: row.provider, ...(await launchWith(provider, row, action, config, roots)) }
}

async function launchWith(provider: Provider, row: SessionRow, action: LaunchAction, config: AppConfig, roots: string[]): Promise<Omit<LaunchResult, 'provider'>> {
  const defaultRoot = roots[0]
  // Last resort, for copying only: without the cd, since the path failed its check.
  const command = buildCommand(row, action, defaultRoot) ?? buildCommand(row, 'resume', defaultRoot) ?? provider.displayCommand({ ...row, cwd: null })
  const mode = row.permissionMode === 'bypassPermissions' ? ' Note: bypass-permissions mode is not restored on resume.' : ''

  if (action === 'focus') {
    if (!row.pid || !pidAlive(row.pid)) return { ok: false, message: 'That session is no longer running.', command }
    const tty = await ttyOf(row.pid)
    if (!tty) return { ok: false, message: `Session is running (pid ${row.pid}) but has no terminal to focus.`, command }
    const tmux = await tmuxFocus(tty)
    const termTty = tmux?.clientTty ?? tty
    const where = tmux ? `tmux pane ${tmux.pane}` : tty
    if (config.terminal === 'copy') {
      return { ok: !!tmux, message: tmux ? `Selected ${where}; switch to its terminal.` : `Open in another terminal: ${tty} (pid ${row.pid}).`, command }
    }
    if (tmux && !tmux.clientTty) return { ok: true, message: `Selected ${where}, but no terminal is attached to it: run tmux attach.`, command }
    const r = await osascript(config.terminal === 'iterm' ? ITERM_FOCUS : TERMINAL_FOCUS, [termTty])
    if (r.ok && r.out === 'found') return { ok: true, message: `Focused ${where}.`, command }
    if (tmux) return { ok: true, message: `Selected ${where}; its terminal (${termTty}) isn't one ${config.terminal === 'iterm' ? 'iTerm2' : 'Terminal'} owns.`, command }
    return {
      ok: false,
      message: `It's open in a terminal ${config.terminal === 'iterm' ? 'iTerm2' : 'Terminal'} doesn't own (${tty}, pid ${row.pid}), for example VS Code.${r.ok ? '' : ` (${r.out})`}`,
      command,
    }
  }

  if (action === 'attach') {
    if (!buildCommand(row, 'attach', defaultRoot)) return { ok: false, message: 'Not a background session.', command }
  } else {
    if (!row.cwd || !SAFE_PATH.test(row.cwd)) return { ok: false, message: 'Unknown or unsafe working directory.', command }
    if (!fs.existsSync(row.cwd)) return { ok: false, message: `Directory no longer exists: ${row.cwd}`, command }
    if (!buildCommand(row, action, defaultRoot)) return { ok: false, message: 'Unsafe characters in the path: copy the command instead.', command }
    // A tool whose windows share one writer can open a live session again: it's another client, not another writer.
    const why = action === 'resume' && !provider.multiClient ? await stillLive(row, provider, roots) : null
    if (why) {
      return { ok: false, message: `Not resuming: ${why}. Two processes writing one transcript lose messages, so focus it or fork instead.`, command }
    }
  }

  if (config.terminal === 'copy') return { ok: false, message: `Copy the command and run it in a terminal.${mode}`, command }

  const r = await osascript(config.terminal === 'iterm' ? ITERM_OPEN : TERMINAL_OPEN, [command])
  if (!r.ok) {
    const perm = /not authori[sz]ed|-1743/i.test(r.out) ? ' macOS needs permission: System Settings → Privacy & Security → Automation.' : ''
    return { ok: false, message: `Couldn't open ${config.terminal === 'iterm' ? 'iTerm2' : 'Terminal'}: ${r.out}.${perm}`, command }
  }
  const verb = action === 'fork' ? 'Forked into' : action === 'attach' ? 'Attached in' : 'Resumed in'
  const shared = provider.multiClient && row.liveStatus ? ` It's also open elsewhere; ${provider.name} windows share the session.` : ''
  return { ok: true, message: `${verb} a new ${config.terminal === 'iterm' ? 'iTerm2' : 'Terminal'} window.${shared}${mode}`, command }
}

/** Open a directory in Finder, or reveal the transcript file. Paths come from the index only. */
export function openPath(target: 'dir' | 'transcript', row: SessionRow): Promise<{ ok: boolean; message: string }> {
  const p = target === 'dir' ? row.cwd : row.transcriptPath
  if (!p || !SAFE_PATH.test(p) || !fs.existsSync(p)) return Promise.resolve({ ok: false, message: 'Path does not exist.' })
  // -R reveals in Finder rather than opening, so a .app directory can't launch.
  const args = ['-R', p]
  return new Promise((resolve) => {
    execFile('open', args, { timeout: 10_000 }, (err) => resolve(err ? { ok: false, message: err.message } : { ok: true, message: 'Opened in Finder.' }))
  })
}

// Opens terminals for resume / fork / attach, and focuses existing ones.
//
// Safety: the client only ever sends a session id and an action. Directory and
// command are resolved here from indexed data, every value is validated and
// shell-quoted, and AppleScript receives the command as argv (never spliced
// into script source). A live session is never plainly resumed: two writers
// on one transcript lose messages.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import type { AppConfig, LaunchAction, LaunchResult, SessionRow } from '../shared/types.ts'
import { UUID_RE } from './indexer.ts'
import { pidAlive, pollAgents, ttyOf } from './live.ts'
import { shellQuote } from './store.ts'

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

function osascript(script: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script, ...args], { timeout: 15_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (String(stdout).trim() || String(stderr).trim() || String(err?.message ?? '')).slice(0, 400) })
    })
  })
}

// No control characters at all: the command is typed into a terminal, where
// the line editor acts on them even inside quotes (^U kills the line, ^O
// accepts it, Tab completes).
export const SAFE_PATH = /^\/[^\x00-\x1f\x7f]*$/

/** Sessions under a non-default config root need CLAUDE_CONFIG_DIR to be found. */
function envPrefix(row: SessionRow, defaultRoot: string): string | null {
  if (!row.configRoot || row.configRoot === defaultRoot) return ''
  return SAFE_PATH.test(row.configRoot) ? `CLAUDE_CONFIG_DIR=${shellQuote(row.configRoot)} ` : null
}

export function buildCommand(row: SessionRow, action: LaunchAction, defaultRoot: string): string | null {
  if (!UUID_RE.test(row.sessionId)) return null
  const env = envPrefix(row, defaultRoot)
  if (env === null) return null
  if (action === 'attach') {
    if (!row.bgId || !/^[\w-]{1,128}$/.test(row.bgId)) return null
    return `${env}claude attach ${row.bgId}`
  }
  if (action === 'focus') return null
  if (!row.cwd || !SAFE_PATH.test(row.cwd)) return null
  const fork = action === 'fork' ? ' --fork-session' : ''
  return `cd ${shellQuote(row.cwd)} && ${env}claude --resume ${row.sessionId}${fork}`
}

const RECENT_WRITE_MS = 2 * 60_000

/**
 * Could something still be writing this transcript? Any doubt counts as yes:
 * a live pid, a listed process, a background session still working, or a
 * transcript written in the last two minutes (catches processes the CLI
 * doesn't list).
 */
async function stillLive(row: SessionRow, roots: string[]): Promise<string | null> {
  if (row.pid && pidAlive(row.pid)) return `it is running (pid ${row.pid})`
  if (row.bgState === 'working' || row.bgState === 'blocked') return 'it is a background session that is still running'
  try {
    const st = fs.statSync(row.transcriptPath)
    if (Date.now() - st.mtimeMs < RECENT_WRITE_MS) return 'its transcript was written in the last two minutes'
  } catch {}
  try {
    for (const root of roots) {
      const live = await pollAgents(roots.length > 1 ? root : undefined)
      const e = live.find((x) => x.sessionId === row.sessionId)
      if (!e) continue
      if (e.pid && pidAlive(e.pid)) return `it is running (pid ${e.pid})`
      if (e.status !== null || e.bgState === 'working' || e.bgState === 'blocked') return 'Claude Code reports it as active'
    }
  } catch {
    if (row.liveStatus !== null) return 'it was last seen live and that can\'t be re-checked'
  }
  return null
}

export async function launch(row: SessionRow, action: LaunchAction, config: AppConfig, roots: string[]): Promise<LaunchResult> {
  const defaultRoot = roots[0]
  const command = buildCommand(row, action, defaultRoot) ?? buildCommand(row, 'resume', defaultRoot) ?? `claude --resume ${row.sessionId}`
  const mode = row.permissionMode === 'bypassPermissions' ? ' Note: bypass-permissions mode is not restored on resume.' : ''

  if (action === 'focus') {
    if (!row.pid || !pidAlive(row.pid)) return { ok: false, message: 'That session is no longer running.', command }
    const tty = await ttyOf(row.pid)
    if (!tty) return { ok: false, message: `Session is running (pid ${row.pid}) but has no terminal to focus.`, command }
    if (config.terminal === 'copy') return { ok: false, message: `Open in another terminal: ${tty} (pid ${row.pid}).`, command }
    const r = await osascript(config.terminal === 'iterm' ? ITERM_FOCUS : TERMINAL_FOCUS, [tty])
    if (r.ok && r.out === 'found') return { ok: true, message: `Focused ${tty}.`, command }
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
    const why = action === 'resume' ? await stillLive(row, roots) : null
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
  return { ok: true, message: `${verb} a new ${config.terminal === 'iterm' ? 'iTerm2' : 'Terminal'} window.${mode}`, command }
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

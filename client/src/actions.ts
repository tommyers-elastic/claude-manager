import { signal } from '@preact/signals'
import type { LaunchAction, SessionRow } from '../../shared/types.ts'
import { api, copyText } from './api.ts'
import { meta, showToast, upsertRows } from './store.ts'

/** A pending launch that needs the user's confirmation (live sessions). */
export const launchConfirm = signal<{ row: SessionRow; tty: string | null } | null>(null)

/** Any session with a live process: never offered a plain resume, whatever its kind. */
export const isLiveInteractive = (r: SessionRow) => r.liveStatus != null
export const isBackground = (r: SessionRow) => r.kind === 'background' || r.bgState != null

export function resumeCommand(r: SessionRow): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  if (isBackground(r) && r.bgId) return `claude attach ${q(r.bgId)}`
  return `${r.cwd ? `cd ${q(r.cwd)} && ` : ''}claude --resume ${q(r.sessionId)}`
}

export async function runLaunch(r: SessionRow, action: LaunchAction) {
  try {
    const res = await api.launch(r.sessionId, action)
    showToast(res.message, res.command)
  } catch (err) {
    showToast((err as Error).message, resumeCommand(r))
  }
}

/**
 * The primary "jump in" action. Never resumes a live interactive session:
 * that would make two processes write one transcript.
 */
export function primaryLaunch(r: SessionRow, tty: string | null = null) {
  if (isBackground(r) && r.bgId && (r.liveStatus != null || r.bgState != null)) {
    void runLaunch(r, 'attach')
    return
  }
  if (isLiveInteractive(r)) {
    launchConfirm.value = { row: r, tty }
    return
  }
  if (meta.value?.config.terminal === 'copy') {
    void copyText(resumeCommand(r)).then(() => showToast('Resume command copied', resumeCommand(r)))
    return
  }
  void runLaunch(r, 'resume')
}

export function primaryLabel(r: SessionRow): string {
  if (isBackground(r) && r.bgId && (r.liveStatus != null || r.bgState != null)) return 'Attach'
  if (isLiveInteractive(r)) return 'Open…'
  return 'Resume'
}

export async function setMeta(
  r: SessionRow,
  patch: Partial<Pick<SessionRow, 'pinned' | 'archived' | 'userLabel' | 'notes'>>,
) {
  try {
    upsertRows([await api.setMeta(r.sessionId, patch)])
  } catch (err) {
    showToast(`Couldn't save: ${(err as Error).message}`)
  }
}

export async function copyWithToast(text: string, what: string) {
  showToast((await copyText(text)) ? `${what} copied` : `Couldn't copy ${what.toLowerCase()}`)
}

/** Only http(s) links from data become hrefs; anything else renders as text. */
export function safeHttpUrl(u: string | null | undefined): string | null {
  if (!u) return null
  try {
    const url = new URL(u)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

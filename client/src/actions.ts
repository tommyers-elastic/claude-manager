import { signal } from '@preact/signals'
import type { LaunchAction, SessionRow } from '../../shared/types.ts'
import { api, copyText } from './api.ts'
import { meta, showToast, upsertRows } from './store.ts'

/** A pending launch that needs the user's confirmation (live sessions). */
export const launchConfirm = signal<{ row: SessionRow; tty: string | null } | null>(null)

export const isLiveInteractive = (r: SessionRow) => r.liveStatus != null && r.kind !== 'background'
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
  if (isLiveInteractive(r)) {
    launchConfirm.value = { row: r, tty }
    return
  }
  if (isBackground(r) && r.bgId) {
    void runLaunch(r, 'attach')
    return
  }
  if (meta.value?.config.terminal === 'copy') {
    void copyText(resumeCommand(r)).then(() => showToast('Resume command copied', resumeCommand(r)))
    return
  }
  void runLaunch(r, 'resume')
}

export function primaryLabel(r: SessionRow): string {
  if (isLiveInteractive(r)) return 'Open…'
  if (isBackground(r) && r.bgId) return 'Attach'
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

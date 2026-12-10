import { signal } from '@preact/signals'
import type { LaunchAction, ProviderId, SessionRow } from '../../shared/types.ts'
import { api, copyText } from './api.ts'
import { totalTokens } from './format.ts'
import { meta, showToast, upsertRows } from './store.ts'

/** A pending launch that needs the user's confirmation (live sessions). */
export const launchConfirm = signal<{ row: SessionRow; tty: string | null } | null>(null)

/**
 * What each tool supports from here (mirrors server/providers: `actions`,
 * `multiClient`). opencode windows are clients of one shared service, so a
 * live opencode session can be opened again; it has no transcript file, fork
 * or focus here.
 */
const CAPS: Record<ProviderId, { fork: boolean; focus: boolean; transcript: boolean; multiClient: boolean; name: string }> = {
  claude: { fork: true, focus: true, transcript: true, multiClient: false, name: 'Claude Code' },
  opencode: { fork: false, focus: false, transcript: false, multiClient: true, name: 'opencode' },
}
export const caps = (r: SessionRow) => CAPS[r.provider] ?? CAPS.claude

/** Any session with a live process. */
export const isLiveInteractive = (r: SessionRow) => r.liveStatus != null
/** Live, and a second window would be a second writer: never offered a plain resume, whatever its kind. */
export const blocksResume = (r: SessionRow) => isLiveInteractive(r) && !caps(r).multiClient
export const isBackground = (r: SessionRow) => r.kind === 'background' || r.bgState != null

export function resumeCommand(r: SessionRow): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
  const cd = r.cwd ? `cd ${q(r.cwd)} && ` : ''
  if (r.provider === 'opencode') return `${cd}opencode -s ${q(r.sessionId)}`
  if (isBackground(r) && r.bgId) return `claude attach ${q(r.bgId)}`
  return `${cd}claude --resume ${q(r.sessionId)}`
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
 * The primary "jump in" action. Never resumes a live interactive session of a
 * tool where that would make two processes write one transcript.
 */
export function primaryLaunch(r: SessionRow, tty: string | null = null) {
  if (isBackground(r) && r.bgId && (r.liveStatus != null || r.bgState != null)) {
    void runLaunch(r, 'attach')
    return
  }
  if (blocksResume(r)) {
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
  if (blocksResume(r)) return 'Open…'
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

// ---------------------------------------------------------------------------
// Bulk actions and export

const BULK_LIMIT = 1000

/** Applies to many sessions; changed rows come back over SSE, so no local patching. */
export async function bulkMeta(ids: string[], patch: { archived?: boolean; pinned?: boolean }) {
  if (!ids.length) return
  const verb =
    patch.archived != null ? (patch.archived ? 'Archived' : 'Unarchived') : patch.pinned ? 'Pinned' : 'Unpinned'
  let updated = 0
  try {
    for (let i = 0; i < ids.length; i += BULK_LIMIT)
      updated += (await api.bulkMeta({ sessionIds: ids.slice(i, i + BULK_LIMIT), ...patch })).updated
    showToast(`${verb} ${updated} session${updated === 1 ? '' : 's'}`)
  } catch (err) {
    showToast(`${updated ? `${verb} ${updated}, then failed` : "Couldn't save"}: ${(err as Error).message}`)
  }
}

function exportRecord(r: SessionRow) {
  return {
    sessionId: r.sessionId,
    label: r.userLabel ?? r.label,
    status: r.status,
    cwd: r.cwd,
    gitBranch: r.gitBranch,
    model: r.model,
    startedAt: r.startedAt,
    lastActivityAt: r.lastActivityAt,
    messageCount: r.messageCount,
    tokensTotal: totalTokens(r.tokens),
    costUsd: r.cost.usd,
    costKind: r.cost.source,
    pinned: r.pinned,
    archived: r.archived,
    provider: r.provider,
  }
}

/** RFC 4180 quoting, plus a leading ' on anything a spreadsheet would run as a formula. */
function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(list: SessionRow[]): string {
  const recs = list.map(exportRecord)
  const keys = Object.keys(recs[0] ?? {}) as (keyof ReturnType<typeof exportRecord>)[]
  const lines = [keys.join(','), ...recs.map((rec) => keys.map((k) => csvCell(rec[k])).join(','))]
  return lines.join('\r\n') + '\r\n'
}

export function exportRows(list: SessionRow[], format: 'csv' | 'json') {
  if (!list.length) {
    showToast('Nothing to export')
    return
  }
  const body = format === 'csv' ? '\ufeff' + toCsv(list) : JSON.stringify(list.map(exportRecord), null, 2) + '\n'
  const blob = new Blob([body], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `claude-sessions-${new Date().toISOString().slice(0, 10)}.${format}`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  showToast(`Exported ${list.length} session${list.length === 1 ? '' : 's'} as ${format.toUpperCase()}`)
}

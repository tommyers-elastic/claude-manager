import type {
  PrState,
  AppConfig,
  BulkMetaRequest,
  LaunchAction,
  LaunchResult,
  SearchHit,
  SessionDetail,
  SessionRow,
  Snapshot,
  UsageReport,
  WorktreeStatus,
  WorktreesReport,
} from '../../shared/types.ts'

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    // Non-JSON error body: fall through with the raw text.
  }
  if (!res.ok) {
    const msg = (data as { error?: string } | null)?.error ?? (text || res.statusText)
    throw new ApiError(res.status, msg)
  }
  return data as T
}

const enc = encodeURIComponent

export const api = {
  snapshot: () => request<Snapshot>('GET', '/api/snapshot'),
  detail: (id: string) => request<SessionDetail>('GET', `/api/session/${enc(id)}`),
  setMeta: (id: string, meta: Partial<Pick<SessionRow, 'pinned' | 'archived' | 'userLabel' | 'notes'>>) =>
    request<SessionRow>('POST', `/api/session/${enc(id)}/meta`, meta),
  launch: (id: string, action: LaunchAction) =>
    request<LaunchResult>('POST', `/api/session/${enc(id)}/launch`, { action }),
  open: (id: string, target: 'dir' | 'transcript') =>
    request<{ ok: boolean; message: string }>('POST', `/api/session/${enc(id)}/open`, { target }),
  search: (q: string, limit = 50) =>
    request<{ hits: SearchHit[]; error?: string }>('GET', `/api/search?q=${enc(q)}&limit=${limit}`),
  bulkMeta: (req: BulkMetaRequest) => request<{ updated: number }>('POST', '/api/sessions/meta', req),
  usage: (days: number) => request<UsageReport>('GET', `/api/usage?days=${days}`),
  worktrees: () => request<WorktreesReport>('GET', '/api/worktrees'),
  worktreeStatus: (path: string) => request<WorktreeStatus>('GET', `/api/worktrees/status?path=${enc(path)}`),
  /** null when gh is unavailable: show the plain link. */
  prState: (url: string) => request<PrState | null>('GET', `/api/pr-state?url=${enc(url)}`),
  /** Same-origin download, so the session cookie goes with it. */
  exportMarkdownUrl: (id: string) => `/api/session/${enc(id)}/export.md`,
  setConfig: (patch: Partial<AppConfig>) => request<AppConfig>('PUT', '/api/config', patch),
  hooks: () => request<{ installed: boolean; settingsPath: string; diff: string }>('GET', '/api/hooks'),
  installHooks: () => request<{ ok: boolean; message: string; backupPath?: string }>('POST', '/api/hooks/install', {}),
  uninstallHooks: () =>
    request<{ ok: boolean; message: string; backupPath?: string }>('POST', '/api/hooks/uninstall', {}),
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Fallback for contexts where the async clipboard API is unavailable.
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}

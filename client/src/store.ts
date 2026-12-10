import { batch, computed, effect, signal } from '@preact/signals'
import type { DerivedStatus, Meta, ProviderId, ServerEvent, SessionRow, Snapshot } from '../../shared/types.ts'
import { api } from './api.ts'
import { STATUS_ORDER, guessHome, shortModel } from './format.ts'

// ---------------------------------------------------------------------------
// Server state

export const rows = signal<Map<string, SessionRow>>(new Map())
export const meta = signal<Meta | null>(null)
export const connection = signal<'connecting' | 'live' | 'offline' | 'unauthorised'>('connecting')
let version = 0
let boot = ''

export const home = computed(() => guessHome([...rows.value.values()]))

function applySnapshot(s: Snapshot) {
  batch(() => {
    rows.value = new Map(s.sessions.map((r) => [r.sessionId, r]))
    meta.value = s.meta
    version = s.version
    boot = s.boot
  })
}

/** Lets components react to a specific row changing (drawer refetch). */
export const rowChanged = signal<{ id: string; n: number }>({ id: '', n: 0 })
let changeCounter = 0

/**
 * Rows whose status (and so section) just changed, with when. The table
 * flashes them so the eye can follow a row that jumped to another group.
 */
export const movedAt = signal<Map<string, number>>(new Map())

export function upsertRows(list: SessionRow[]) {
  const next = new Map(rows.value)
  const moved = new Map(movedAt.value)
  const t = Date.now()
  let changed = false
  for (const [id, at] of moved) if (t - at > 3000) { moved.delete(id); changed = true }
  for (const r of list) {
    const prev = next.get(r.sessionId)
    if (prev && prev.status !== r.status) { moved.set(r.sessionId, t); changed = true }
    next.set(r.sessionId, r)
  }
  if (changed) movedAt.value = moved
  rows.value = next
  for (const r of list) rowChanged.value = { id: r.sessionId, n: ++changeCounter }
}

function applyEvent(ev: ServerEvent) {
  switch (ev.type) {
    case 'snapshot':
      applySnapshot(ev.snapshot)
      break
    case 'upsert':
      if (ev.version <= version) break // already applied (replay overlap)
      upsertRows(ev.rows)
      version = Math.max(version, ev.version)
      break
    case 'remove': {
      if (ev.version <= version) break
      const next = new Map(rows.value)
      for (const id of ev.sessionIds) next.delete(id)
      rows.value = next
      version = Math.max(version, ev.version)
      break
    }
    case 'meta':
      if (ev.version <= version) break
      meta.value = ev.meta
      version = Math.max(version, ev.version)
      break
    case 'notify':
      notify(ev.title, ev.body, ev.sessionId, ev.kind)
      break
  }
}

let es: EventSource | null = null
let retry = 0

export function connect() {
  es?.close()
  connection.value = connection.value === 'live' ? 'connecting' : connection.value
  es = new EventSource(`/api/events?since=${version}&boot=${encodeURIComponent(boot)}`, { withCredentials: true })
  es.onopen = () => {
    retry = 0
    connection.value = 'live'
  }
  es.onmessage = (m) => {
    try {
      applyEvent(JSON.parse(m.data) as ServerEvent)
    } catch (err) {
      console.error('bad event', err)
    }
  }
  es.onerror = () => {
    // Reconnect ourselves so the URL carries the latest version.
    es?.close()
    es = null
    connection.value = 'offline'
    const delay = Math.min(15000, 500 * 2 ** retry++)
    setTimeout(async () => {
      // Distinguish "server down" from "cookie missing" for a useful message.
      try {
        applySnapshot(await api.snapshot())
      } catch (err) {
        const status = (err as { status?: number }).status
        if (status === 401 || status === 403) {
          connection.value = 'unauthorised'
          return
        }
        // Server unreachable: keep retrying.
      }
      connect()
    }, delay)
  }
}

export async function loadInitial() {
  try {
    applySnapshot(await api.snapshot())
  } catch (err) {
    if ((err as { status?: number }).status === 401 || (err as { status?: number }).status === 403) {
      connection.value = 'unauthorised'
      return
    }
  }
  connect()
}

// ---------------------------------------------------------------------------
// Notifications

export const notifyPermission = signal<NotificationPermission | 'unsupported'>(
  typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
)

export async function requestNotifyPermission() {
  if (typeof Notification === 'undefined') return
  notifyPermission.value = await Notification.requestPermission()
}

let audio: AudioContext | null = null
function beep() {
  try {
    audio ??= new AudioContext()
    const o = audio.createOscillator()
    const g = audio.createGain()
    o.frequency.value = 880
    g.gain.setValueAtTime(0.0001, audio.currentTime)
    g.gain.exponentialRampToValueAtTime(0.08, audio.currentTime + 0.01)
    g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.18)
    o.connect(g).connect(audio.destination)
    o.start()
    o.stop(audio.currentTime + 0.2)
  } catch {
    // Audio may be blocked until a user gesture; that's fine.
  }
}

function notify(title: string, body: string, sessionId: string, kind: string) {
  // With several tabs open, only the visible one beeps (the OS notification is deduped by tag).
  if (meta.value?.config.notifySound && document.visibilityState === 'visible') beep()
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  const n = new Notification(title, { body, tag: `${kind}:${sessionId}` })
  n.onclick = () => {
    window.focus()
    selectedId.value = sessionId
    drawerId.value = sessionId
  }
}

// ---------------------------------------------------------------------------
// UI state

function persisted<T>(key: string, initial: T) {
  let start = initial
  try {
    const raw = localStorage.getItem(key)
    if (raw != null) start = JSON.parse(raw) as T
  } catch {
    // Ignore corrupt local settings.
  }
  const s = signal<T>(start)
  effect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(s.value))
    } catch {
      // Storage full or disabled.
    }
  })
  return s
}

export const now = signal(Date.now())
setInterval(() => (now.value = Date.now()), 10_000)

export const selectedId = signal<string | null>(null)
/** The cursor row is highlighted only while its flyout is open or the keyboard is driving. */
export const keyboardNav = signal(false)
export const drawerId = signal<string | null>(null)
export const showStale = signal(false)
export const showArchived = persisted('cm.showArchived', false)
export const groupBy = persisted<'status' | 'repo'>('cm.groupBy', 'status')
export const filterText = signal('')
export const statusFilter = persisted<DerivedStatus[]>('cm.statusFilter', [])
export const kindFilter = persisted<'' | 'interactive' | 'background'>('cm.kindFilter', '')
export const modelFilter = persisted<string>('cm.modelFilter', '')
export const dirFilter = persisted<string>('cm.dirFilter', '')
export const providerFilter = persisted<'' | ProviderId>('cm.providerFilter', '')
/** Path of a linked worktree: only sessions that worked in it. */
export const worktreeFilter = signal<string>('')
/** Sidebar "Archived": only archived sessions. */
export const archivedOnly = signal(false)
export const sidebarCollapsed = persisted('cm.sidebarCollapsed', false)
export const drawerTab = persisted<'overview' | 'activity' | 'subagents' | 'files' | 'details'>('cm.drawerTab', 'overview')
export type SortKey = 'activity' | 'age' | 'tokens' | 'cost' | 'size' | 'context' | 'label'
export const sort = persisted<{ key: SortKey; dir: 1 | -1 } | null>('cm.sort', null)
export const searchResults = signal<import('../../shared/types.ts').SearchHit[] | null>(null)
export const searchError = signal<string | null>(null)
export const searching = signal(false)
export const toast = signal<{ text: string; command?: string; n: number } | null>(null)

let toastN = 0
export function showToast(text: string, command?: string) {
  const n = ++toastN
  toast.value = { text, command, n }
  setTimeout(() => {
    if (toast.value?.n === n) toast.value = null
  }, command ? 12000 : 4000)
}

/** Columns after the session title (which always shows). */
export const COLUMN_IDS = ['model', 'subagents', 'context', 'tokens', 'cost', 'size', 'kind', 'age', 'activity'] as const
export type ColumnId = (typeof COLUMN_IDS)[number]
export const hiddenColumns = persisted<ColumnId[]>('cm.hiddenColumns.v3', ['size', 'kind', 'age'])

// ---------------------------------------------------------------------------
// Derived lists

const isLive = (r: SessionRow) => r.liveStatus != null || r.bgState === 'working' || r.bgState === 'blocked'

function matchesText(r: SessionRow, q: string): boolean {
  if (!q) return true
  const hay = [r.userLabel, r.label, r.summary, r.firstPrompt, r.cwd, r.gitBranch, r.sessionId, r.liveName]
    .filter(Boolean)
    .join('\n')
    .toLowerCase()
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w))
}

/** Rows that pass filters, before the stale/archived visibility rules. */
export const filtered = computed(() => {
  const q = filterText.value.trim()
  const sf = statusFilter.value
  const kf = kindFilter.value
  const mf = modelFilter.value
  const df = dirFilter.value
  const pf = providerFilter.value
  const wf = worktreeFilter.value
  const ao = archivedOnly.value
  const out: SessionRow[] = []
  for (const r of rows.value.values()) {
    if (ao && !r.archived) continue
    if (wf && !r.worktrees.some((w) => w.path === wf)) continue
    if (sf.length && !sf.includes(r.status)) continue
    if (kf && r.kind !== kf && !(kf === 'interactive' && r.kind == null)) continue
    if (mf && r.model !== mf && !r.models.includes(mf)) continue
    if (df && (r.repoName ?? r.cwd) !== df) continue
    if (pf && r.provider !== pf) continue
    if (!matchesText(r, q)) continue
    out.push(r)
  }
  return out
})

const isHiddenArchived = (r: SessionRow) => r.archived && !isLive(r) && !showArchived.value && !archivedOnly.value
const isHiddenStale = (r: SessionRow) =>
  r.status === 'stale' && !r.pinned && !showStale.value && !archivedOnly.value && !statusFilter.value.includes('stale')

export const staleHiddenCount = computed(
  () => filtered.value.filter((r) => !isHiddenArchived(r) && r.status === 'stale' && !r.pinned).length,
)
export const archivedCount = computed(() => [...rows.value.values()].filter((r) => r.archived && !isLive(r)).length)

const ts = (s: string | null) => (s ? Date.parse(s) || 0 : 0)

function byActivity(a: SessionRow, b: SessionRow) {
  return ts(b.lastActivityAt) - ts(a.lastActivityAt)
}

function sortValue(r: SessionRow, key: SortKey): number | string {
  switch (key) {
    case 'activity':
      return ts(r.lastActivityAt)
    case 'age':
      return ts(r.startedAt)
    case 'tokens':
      return r.tokens.input + r.tokens.output + r.tokens.cacheRead + r.tokens.cacheWrite5m + r.tokens.cacheWrite1h
    case 'cost':
      return r.cost.usd ?? -1
    case 'size':
      return r.transcriptBytes
    case 'context':
      return r.context.pct ?? (r.context.tokens != null ? r.context.tokens / 1e9 : -1)
    case 'label':
      return (r.userLabel ?? r.label).toLowerCase()
  }
}

export interface Section {
  key: string
  title: string
  status?: DerivedStatus
  ids: string[]
}

/** The order the list *should* have right now. */
export const liveSections = computed<Section[]>(() => {
  const visible = filtered.value.filter((r) => !isHiddenArchived(r) && !isHiddenStale(r))
  const s = sort.value
  if (s) {
    const sorted = [...visible].sort((a, b) => {
      const va = sortValue(a, s.key)
      const vb = sortValue(b, s.key)
      return (va < vb ? -1 : va > vb ? 1 : 0) * s.dir
    })
    return [{ key: 'sorted', title: '', ids: sorted.map((r) => r.sessionId) }]
  }
  const pinFirst = (a: SessionRow, b: SessionRow) => Number(b.pinned) - Number(a.pinned) || byActivity(a, b)
  if (groupBy.value === 'repo') {
    const groups = new Map<string, SessionRow[]>()
    for (const r of visible) {
      const k = r.repoName ?? r.cwd ?? '(unknown directory)'
      let g = groups.get(k)
      if (!g) groups.set(k, (g = []))
      g.push(r)
    }
    const rank = (r: SessionRow) => STATUS_ORDER.indexOf(r.status)
    return [...groups.entries()]
      .map(([k, list]) => {
        list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || rank(a) - rank(b) || byActivity(a, b))
        return { key: 'repo:' + k, title: k, ids: list.map((r) => r.sessionId), top: Math.max(...list.map((r) => ts(r.lastActivityAt))) }
      })
      .sort((a, b) => b.top - a.top)
      .map(({ top: _top, ...s }) => s)
  }
  const out: Section[] = []
  for (const st of STATUS_ORDER) {
    const list = visible.filter((r) => r.status === st).sort(pinFirst)
    if (list.length) out.push({ key: st, title: st, status: st, ids: list.map((r) => r.sessionId) })
  }
  return out
})

// Order freezing: while the pointer is over the table, keep row positions and
// count pending changes. User-driven changes (filters, sort, toggles) apply at once.
export const pointerOverTable = signal(false)

// The order must never stay frozen because the pointer happens to be parked
// over the table: release it when the window loses focus or is hidden, on
// keyboard navigation, and after 10 s without pointer movement.
let idleTimer: number | undefined
export function pointerActive() {
  pointerOverTable.value = true
  clearTimeout(idleTimer)
  idleTimer = window.setTimeout(() => (pointerOverTable.value = false), 10_000)
}
export function releaseFreeze() {
  clearTimeout(idleTimer)
  pointerOverTable.value = false
}
if (typeof window !== 'undefined') {
  window.addEventListener('blur', releaseFreeze)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') releaseFreeze() })
  window.addEventListener('keydown', releaseFreeze)
}
export const shownSections = signal<Section[]>([])
const userInputsKey = computed(() =>
  JSON.stringify([
    filterText.value,
    statusFilter.value,
    kindFilter.value,
    modelFilter.value,
    dirFilter.value,
    providerFilter.value,
    worktreeFilter.value,
    archivedOnly.value,
    sort.value,
    groupBy.value,
    showStale.value,
    showArchived.value,
  ]),
)
let appliedInputsKey = ''

const flat = (s: Section[]) => s.flatMap((x) => x.ids)

effect(() => {
  const live = liveSections.value
  const key = userInputsKey.value
  if (!pointerOverTable.value || key !== appliedInputsKey || shownSections.peek().length === 0) {
    appliedInputsKey = key
    shownSections.value = live
  }
})

export const pendingUpdates = computed(() => {
  const a = flat(shownSections.value)
  const b = flat(liveSections.value)
  if (a.length === b.length && a.every((id, i) => id === b[i])) return 0
  const pos = new Map(a.map((id, i) => [id, i]))
  let n = 0
  b.forEach((id, i) => {
    if (pos.get(id) !== i) n++
  })
  for (const id of a) if (!b.includes(id)) n++
  return Math.max(1, n)
})

export function applyPendingOrder() {
  appliedInputsKey = userInputsKey.value
  shownSections.value = liveSections.value
}

/** Visible row ids in display order, for keyboard navigation. */
export const visibleIds = computed(() => flat(shownSections.value).filter((id) => rows.value.has(id)))

export const statusCounts = computed(() => {
  const c: Partial<Record<DerivedStatus, number>> = {}
  for (const r of rows.value.values()) {
    if (r.archived && !isLive(r)) continue
    c[r.status] = (c[r.status] ?? 0) + 1
  }
  return c
})

export const allModels = computed(() => {
  const m = new Map<string, number>()
  for (const r of rows.value.values()) for (const x of new Set([r.model, ...r.models])) if (x) m.set(x, (m.get(x) ?? 0) + 1)
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
})

/** Which tool each model id was seen with (the first row's), for display. */
export const modelProvider = computed(() => {
  const m = new Map<string, ProviderId>()
  for (const r of rows.value.values()) for (const x of [r.model, ...r.models]) if (x && !m.has(x)) m.set(x, r.provider)
  return m
})

/** Short model names for menus and chips; the full id where two models would share one. */
export const modelLabels = computed(() => {
  const short = allModels.value.map((x) => shortModel(x, modelProvider.value.get(x)))
  return new Map(allModels.value.map((x, i) => [x, short.indexOf(short[i]) !== short.lastIndexOf(short[i]) ? x : short[i]]))
})

/** Repositories (or directories) with how many non-stale, non-archived sessions they have, busiest first. */
export const dirCounts = computed(() => {
  const m = new Map<string, number>()
  for (const r of rows.value.values()) {
    const k = r.repoName ?? r.cwd
    if (!k || (r.archived && !isLive(r))) continue
    m.set(k, (m.get(k) ?? 0) + (r.status === 'stale' ? 0 : 1))
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
})
export const allDirs = computed(() => dirCounts.value.map(([k]) => k))

/** Which tools the listed sessions come from. The app is Claude-first: tool UI only appears once there's more than one. */
export const providersPresent = computed(() => {
  const s = new Set<ProviderId>()
  for (const r of rows.value.values()) s.add(r.provider)
  return s
})
export const multiProvider = computed(() => providersPresent.value.size > 1)

/** Clear every list filter (sidebar scope, search, chips). */
export function clearFilters() {
  batch(() => {
    filterText.value = ''
    statusFilter.value = []
    kindFilter.value = ''
    modelFilter.value = ''
    dirFilter.value = ''
    providerFilter.value = ''
    worktreeFilter.value = ''
    archivedOnly.value = false
    searchResults.value = null
  })
}

// ---------------------------------------------------------------------------
// View (reflected in the URL hash so a reload keeps it)

export type View = 'sessions' | 'usage' | 'worktrees'
const viewFromHash = (): View => (location.hash === '#usage' ? 'usage' : location.hash === '#worktrees' ? 'worktrees' : 'sessions')
export const view = signal<View>(typeof location === 'undefined' ? 'sessions' : viewFromHash())
if (typeof window !== 'undefined') {
  const sync = () => (view.value = viewFromHash())
  window.addEventListener('hashchange', sync)
  window.addEventListener('popstate', sync)
  effect(() => {
    const v = view.value
    if (viewFromHash() === v) return
    history.pushState(null, '', v === 'sessions' ? location.pathname + location.search : `#${v}`)
  })
}

export const usageDays = persisted<number>('cm.usageDays', 30)

// ---------------------------------------------------------------------------
// Multi-select (checkboxes), separate from the keyboard cursor `selectedId`

export const checked = signal<ReadonlySet<string>>(new Set())
let rangeAnchor: string | null = null

/** Toggle one id; with `range`, apply the clicked row's new state from the last anchor to it. */
export function toggleChecked(id: string, range = false) {
  const next = new Set(checked.value)
  const on = !next.has(id)
  const ids = visibleIds.value
  const a = range && rangeAnchor ? ids.indexOf(rangeAnchor) : -1
  const b = ids.indexOf(id)
  if (a >= 0 && b >= 0) {
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) on ? next.add(ids[i]) : next.delete(ids[i])
  } else {
    on ? next.add(id) : next.delete(id)
  }
  rangeAnchor = id
  checked.value = next
}

export function setChecked(ids: Iterable<string>) {
  checked.value = new Set(ids)
  rangeAnchor = null
}

// Drop ids whose rows have gone (transcript deleted).
effect(() => {
  const all = rows.value
  const cur = checked.peek()
  if (![...cur].some((id) => !all.has(id))) return
  checked.value = new Set([...cur].filter((id) => all.has(id)))
})

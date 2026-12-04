import type { ComponentChildren, RefObject } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { AppConfig, DerivedStatus, SessionRow } from '../../../shared/types.ts'
import { bulkMeta, exportRows } from '../actions.ts'
import { api } from '../api.ts'
import { STATUS_LABEL, STATUS_ORDER, compact, shortModel } from '../format.ts'
import {
  allDirs,
  allModels,
  archivedCount,
  checked,
  connection,
  dirFilter,
  filterText,
  groupBy,
  hiddenColumns,
  kindFilter,
  meta,
  modelFilter,
  notifyPermission,
  requestNotifyPermission,
  searchError,
  searchResults,
  searching,
  setChecked,
  showArchived,
  showStale,
  showToast,
  statusCounts,
  statusFilter,
  rows,
  view,
  visibleIds,
} from '../store.ts'
import { hooksModal } from './Dialogs.tsx'
import { ALL_COLUMNS } from './Table.tsx'

export async function updateConfig(patch: Partial<AppConfig>) {
  try {
    const config = await api.setConfig(patch)
    if (meta.value) meta.value = { ...meta.value, config }
  } catch (err) {
    showToast(`Couldn't save settings: ${(err as Error).message}`)
  }
}

let searchSeq = 0
export async function runSearch(q: string) {
  const seq = ++searchSeq
  const query = q.trim()
  if (!query) {
    searchResults.value = null
    return
  }
  searching.value = true
  searchError.value = null
  try {
    const res = await api.search(query)
    // A newer search, or clearing the box, supersedes this response.
    if (seq !== searchSeq || filterText.value.trim() !== query) return
    searchResults.value = res.hits
    searchError.value = res.error ?? null
  } catch (err) {
    searchError.value = (err as Error).message
    searchResults.value = []
  } finally {
    searching.value = false
  }
}

const STALE_PRESETS: [string, number | null][] = [
  ['1 day', 1],
  ['3 days', 3],
  ['7 days', 7],
  ['30 days', 30],
  ['Never hide', null],
]

function StaleSelect() {
  const cfg = meta.value?.config
  if (!cfg) return null
  const preset = STALE_PRESETS.some(([, v]) => v === cfg.staleDays)
  const value = preset ? String(cfg.staleDays) : 'custom'
  const retention = meta.value?.retentionDays ?? 30
  return (
    <label class="field" title="Closed sessions idle longer than this are hidden">
      <span class="muted">Hide after</span>
      <select
        class="input"
        value={value}
        onChange={(e) => {
          const v = (e.target as HTMLSelectElement).value
          if (v === 'custom') {
            const raw = prompt('Hide closed sessions idle for more than how many days?', String(cfg.staleDays ?? 14))
            const n = raw == null ? NaN : Number(raw)
            if (Number.isFinite(n) && n > 0) void updateConfig({ staleDays: n })
            else (e.target as HTMLSelectElement).value = value
            return
          }
          void updateConfig({ staleDays: v === 'null' ? null : Number(v) })
        }}
      >
        {STALE_PRESETS.map(([l, v]) => (
          <option key={l} value={String(v)}>
            {l}
          </option>
        ))}
        <option value="custom">{preset ? 'Custom…' : `${cfg.staleDays} days`}</option>
      </select>
      {(cfg.staleDays == null || cfg.staleDays > retention) && (
        <span class="warn-text" title={`Claude Code deletes transcripts after ${retention} days (cleanupPeriodDays)`}>
          beyond {retention}d retention
        </span>
      )}
    </label>
  )
}

function Settings({ onClose }: { onClose: () => void }) {
  const cfg = meta.value?.config
  if (!cfg) return null
  const num = (k: 'contextWarnPct' | 'contextDangerPct') => (
    <input
      class="input num-input"
      type="number"
      min={1}
      max={100}
      value={cfg[k]}
      onChange={(e) => {
        const n = Number((e.target as HTMLInputElement).value)
        if (n > 0 && n <= 100) void updateConfig({ [k]: n })
      }}
    />
  )
  const check = (k: 'notifyNeedsYou' | 'notifyContext' | 'notifySound', label: string) => (
    <label class="check">
      <input type="checkbox" checked={cfg[k]} onChange={(e) => updateConfig({ [k]: (e.target as HTMLInputElement).checked })} />
      {label}
    </label>
  )
  return (
    <div class="popover" role="dialog" aria-label="Settings">
      <div class="popover-head">
        <strong>Settings</strong>
        <button class="icon-btn" aria-label="Close settings" onClick={onClose}>
          ×
        </button>
      </div>
      <fieldset>
        <legend>Resume opens</legend>
        {(['iterm', 'terminal', 'copy'] as const).map((t) => (
          <label class="check" key={t}>
            <input type="radio" name="terminal" checked={cfg.terminal === t} onChange={() => updateConfig({ terminal: t })} />
            {t === 'iterm' ? 'iTerm2' : t === 'terminal' ? 'Terminal.app' : 'Nothing: copy the command'}
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>Notifications</legend>
        {check('notifyNeedsYou', 'When a session needs you')}
        {check('notifyContext', 'When context passes a threshold')}
        {check('notifySound', 'Play a sound')}
        {notifyPermission.value !== 'granted' && notifyPermission.value !== 'unsupported' && (
          <button class="btn" onClick={requestNotifyPermission}>
            Allow browser notifications
          </button>
        )}
        {notifyPermission.value === 'denied' && <p class="small muted">Blocked in browser settings.</p>}
      </fieldset>
      <fieldset>
        <legend>Context bar</legend>
        <label class="field">
          Warn at {num('contextWarnPct')}%
        </label>
        <label class="field">
          Danger at {num('contextDangerPct')}%
        </label>
      </fieldset>
      <fieldset>
        <legend>Columns</legend>
        <div class="col-grid">
          {ALL_COLUMNS.filter((c) => c.id !== 'label').map((c) => (
            <label class="check" key={c.id}>
              <input
                type="checkbox"
                checked={!hiddenColumns.value.includes(c.id)}
                onChange={(e) => {
                  const on = (e.target as HTMLInputElement).checked
                  hiddenColumns.value = on
                    ? hiddenColumns.value.filter((x) => x !== c.id)
                    : [...hiddenColumns.value, c.id]
                }}
              />
              {c.title}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Hooks</legend>
        <p class="small muted">
          {meta.value?.hooksInstalled
            ? 'Installed: sessions report events to this app instantly.'
            : 'Not installed: status comes from polling every few seconds.'}
        </p>
        <button class="btn" onClick={() => (hooksModal.value = true)}>
          {meta.value?.hooksInstalled ? 'Review or remove hooks…' : 'Install hooks…'}
        </button>
      </fieldset>
    </div>
  )
}

function Chip<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T | ''
  options: { value: T; label: string }[]
  onChange: (v: T | '') => void
}) {
  return (
    <select
      class={`input chip${value ? ' active' : ''}`}
      aria-label={`Filter by ${label.toLowerCase()}`}
      value={value}
      onChange={(e) => onChange((e.target as HTMLSelectElement).value as T | '')}
    >
      <option value="">{label}: any</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

/** Closes a popover on an outside click or Escape. */
function useDismiss(open: boolean, anchor: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (anchor.current && !anchor.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])
}

const rowsFor = (ids: Iterable<string>) => {
  const all = rows.value
  return [...ids].map((id) => all.get(id)).filter((r): r is SessionRow => r != null)
}

/** Export of every visible row, offered while nothing is selected. */
function ExportMenu() {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  useDismiss(open, anchor, () => setOpen(false))
  const n = visibleIds.value.length
  const run = (f: 'csv' | 'json') => {
    setOpen(false)
    exportRows(rowsFor(visibleIds.value), f)
  }
  return (
    <div class="popover-anchor" ref={anchor}>
      <button class="btn" aria-haspopup="menu" aria-expanded={open} disabled={!n} onClick={() => setOpen(!open)}>
        Export
      </button>
      {open && (
        <div class="menu" role="menu" aria-label="Export visible sessions">
          <p class="menu-note small muted">
            {n} visible session{n === 1 ? '' : 's'}
          </p>
          <button role="menuitem" onClick={() => run('csv')}>
            CSV
          </button>
          <button role="menuitem" onClick={() => run('json')}>
            JSON
          </button>
        </div>
      )}
    </div>
  )
}

function BulkBar() {
  const sel = checked.value
  if (!sel.size) return null
  const ids = [...sel]
  const vis = visibleIds.value
  const hidden = ids.filter((id) => !vis.includes(id)).length
  // Export in display order, then anything selected but now hidden.
  const ordered = () => [...vis.filter((id) => sel.has(id)), ...ids.filter((id) => !vis.includes(id))]
  const Act = ({ onClick, children }: { onClick: () => void; children: ComponentChildren }) => (
    <button class="link-btn" onClick={onClick}>
      {children}
    </button>
  )
  return (
    <div class="top-row bulk-bar" role="region" aria-label="Selected sessions">
      <strong class="num">{sel.size} selected</strong>
      {hidden > 0 && <span class="muted small">({hidden} hidden by filters)</span>}
      <span class="dotsep" aria-hidden="true">·</span>
      <Act onClick={() => bulkMeta(ids, { archived: true })}>Archive</Act>
      <Act onClick={() => bulkMeta(ids, { archived: false })}>Unarchive</Act>
      <span class="dotsep" aria-hidden="true">·</span>
      <Act onClick={() => bulkMeta(ids, { pinned: true })}>Pin</Act>
      <Act onClick={() => bulkMeta(ids, { pinned: false })}>Unpin</Act>
      <span class="dotsep" aria-hidden="true">·</span>
      <Act onClick={() => exportRows(rowsFor(ordered()), 'csv')}>Export CSV</Act>
      <Act onClick={() => exportRows(rowsFor(ordered()), 'json')}>Export JSON</Act>
      <span class="dotsep" aria-hidden="true">·</span>
      <Act onClick={() => setChecked([])}>Clear</Act>
      <span class="muted small hint">Shift-click selects a range · x toggles · Esc clears</span>
    </div>
  )
}

function ViewSwitch() {
  const v = view.value
  return (
    <div class="seg" role="group" aria-label="View">
      <button class={v === 'sessions' ? 'on' : ''} aria-pressed={v === 'sessions'} onClick={() => (view.value = 'sessions')}>
        Sessions
      </button>
      <button class={v === 'usage' ? 'on' : ''} aria-pressed={v === 'usage'} onClick={() => (view.value = 'usage')}>
        Usage
      </button>
      <button class={v === 'worktrees' ? 'on' : ''} aria-pressed={v === 'worktrees'} onClick={() => (view.value = 'worktrees')}>
        Worktrees
      </button>
    </div>
  )
}

export function Header() {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  useDismiss(settingsOpen, anchor, () => setSettingsOpen(false))
  const sessionsView = view.value === 'sessions'
  const m = meta.value
  const counts = statusCounts.value
  const conn = connection.value
  const anyFilter =
    filterText.value || statusFilter.value.length || kindFilter.value || modelFilter.value || dirFilter.value

  const toggleStatus = (s: DerivedStatus) => {
    const cur = statusFilter.value
    statusFilter.value = cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]
    if (s === 'stale' && !cur.includes(s)) showStale.value = true
  }

  const hasBackground = [...rows.value.values()].some((r) => r.kind === 'background' && r.status !== 'stale')
  return (
    <header class="top">
      <div class="top-row">
        <h1 class="brand">
          <Logo />
          <span>Claude sessions</span>
        </h1>
        <ViewSwitch />
        {sessionsView && (
          <nav class="counts" aria-label="Sessions by status">
            {STATUS_ORDER.map((s) =>
              counts[s] ? (
                <button
                  key={s}
                  class={`count s-${s}${statusFilter.value.includes(s) ? ' on' : ''}`}
                  aria-pressed={statusFilter.value.includes(s)}
                  onClick={() => toggleStatus(s)}
                  title={`Show only ${STATUS_LABEL[s].toLowerCase()}`}
                >
                  <span class="dot" aria-hidden="true" />
                  <span class="num">{counts[s]}</span> {STATUS_LABEL[s]}
                </button>
              ) : null,
            )}
          </nav>
        )}
        <span class="spacer" />
        {m?.indexing && m.indexing.done < m.indexing.total && (
          <span class="muted small">
            Indexing {m.indexing.done}/{m.indexing.total}
          </span>
        )}
        {m && (
          <span class="muted small num" title="Tokens across all sessions since local midnight">
            {compact(m.tokensToday)} tokens today
          </span>
        )}
        {m && (m.daemon?.running || hasBackground) && (
          <span
            class={`health ${m.daemon?.running ? 'ok' : 'off'}`}
            title={`Claude Code's background-session daemon (runs claude --bg sessions): ${m.daemon?.detail ?? 'unknown'}`}
          >
            <span class="dot" aria-hidden="true" /> bg daemon {m.daemon?.running ? 'on' : 'off'}
          </span>
        )}
        <span class={`health ${conn === 'live' ? 'ok' : 'bad'}`} title={`Connection: ${conn}`}>
          <span class="dot" aria-hidden="true" /> {conn === 'live' ? 'live' : conn}
        </span>
        <div class="popover-anchor" ref={anchor}>
          <button class="btn" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(!settingsOpen)}>
            Settings
          </button>
          {settingsOpen && <Settings onClose={() => setSettingsOpen(false)} />}
        </div>
      </div>
      {sessionsView && (
        <div class="top-row filters">
          <form
            class="search"
            role="search"
            onSubmit={(e) => {
              e.preventDefault()
              void runSearch(filterText.value)
            }}
          >
            <input
              id="search"
              class="input"
              type="search"
              placeholder="Filter sessions (/)  ·  Enter searches transcripts"
              aria-label="Filter sessions; press Enter to search transcripts"
              value={filterText.value}
              onInput={(e) => {
                filterText.value = (e.target as HTMLInputElement).value
                if (!filterText.value) searchResults.value = null
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  filterText.value = ''
                  searchResults.value = null
                  ;(e.target as HTMLInputElement).blur()
                }
              }}
            />
            <button class="btn" type="submit" disabled={!filterText.value.trim() || searching.value}>
              {searching.value ? 'Searching…' : 'Search transcripts'}
            </button>
          </form>
          <Chip
            label="Kind"
            value={kindFilter.value}
            options={[
              { value: 'interactive', label: 'Interactive' },
              { value: 'background', label: 'Background' },
            ]}
            onChange={(v) => (kindFilter.value = v)}
          />
          <Chip
            label="Model"
            value={modelFilter.value}
            options={allModels.value.map((x) => ({ value: x, label: shortModel(x) }))}
            onChange={(v) => (modelFilter.value = v)}
          />
          <Chip
            label="Directory"
            value={dirFilter.value}
            options={allDirs.value.map((x) => ({ value: x, label: x }))}
            onChange={(v) => (dirFilter.value = v)}
          />
          {anyFilter ? (
            <button
              class="link-btn"
              onClick={() => {
                filterText.value = ''
                statusFilter.value = []
                kindFilter.value = ''
                modelFilter.value = ''
                dirFilter.value = ''
                searchResults.value = null
              }}
            >
              Clear filters
            </button>
          ) : null}
          <span class="spacer" />
          <div class="seg" role="group" aria-label="Group by">
            <button class={groupBy.value === 'status' ? 'on' : ''} aria-pressed={groupBy.value === 'status'} onClick={() => (groupBy.value = 'status')}>
              By status
            </button>
            <button class={groupBy.value === 'repo' ? 'on' : ''} aria-pressed={groupBy.value === 'repo'} onClick={() => (groupBy.value = 'repo')}>
              By repo
            </button>
          </div>
          <StaleSelect />
          <label class="check small">
            <input type="checkbox" checked={showStale.value} onChange={(e) => (showStale.value = (e.target as HTMLInputElement).checked)} />
            Stale
          </label>
          <label class="check small">
            <input
              type="checkbox"
              checked={showArchived.value}
              onChange={(e) => (showArchived.value = (e.target as HTMLInputElement).checked)}
            />
            Archived{archivedCount.value ? ` (${archivedCount.value})` : ''}
          </label>
          {checked.value.size === 0 && <ExportMenu />}
        </div>
      )}
      {sessionsView && <BulkBar />}
    </header>
  )
}

/** App mark: a stack of sessions, the top one flagged. Original artwork. */
export function Logo() {
  return (
    <svg class="logo" width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--brand)" />
      <rect x="8" y="9" width="11" height="3" rx="1.5" fill="var(--brand-ink)" />
      <circle cx="23.5" cy="10.5" r="2.5" fill="var(--brand-ink)" />
      <rect x="8" y="15" width="16" height="3" rx="1.5" fill="var(--brand-ink)" opacity="0.75" />
      <rect x="8" y="21" width="13" height="3" rx="1.5" fill="var(--brand-ink)" opacity="0.5" />
    </svg>
  )
}

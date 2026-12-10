import type { RefObject } from 'preact'
import { logoSvg } from '../logo.ts'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { AppConfig, SessionRow } from '../../../shared/types.ts'
import { bulkMeta, exportRows } from '../actions.ts'
import { api } from '../api.ts'
import { PROVIDER_LABEL, STATUS_LABEL, hasFullTextTerm } from '../format.ts'
import {
  allDirs,
  allModels,
  archivedCount,
  archivedOnly,
  checked,
  clearFilters,
  dirFilter,
  filterText,
  groupBy,
  hiddenColumns,
  kindFilter,
  meta,
  modelFilter,
  modelLabels,
  multiProvider,
  notifyPermission,
  providerFilter,
  providersPresent,
  requestNotifyPermission,
  rows,
  searchError,
  searchResults,
  searching,
  setChecked,
  showArchived,
  showStale,
  showToast,
  statusFilter,
  view,
  visibleIds,
  worktreeFilter,
} from '../store.ts'
import { hooksModal } from './Dialogs.tsx'
import { IconClose, IconDisplay, IconFilter, IconMore, IconSearch } from './Icons.tsx'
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

export function StaleSelect() {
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

export function Settings({ onClose }: { onClose: () => void }) {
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
        <legend>Hooks</legend>
        <p class="small muted">
          {meta.value?.hooksInstalled
            ? 'Installed: Claude Code sessions report events to this app instantly.'
            : 'Not installed: Claude Code status comes from polling every few seconds.'}
        </p>
        <button class="btn" onClick={() => (hooksModal.value = true)}>
          {meta.value?.hooksInstalled ? 'Review or remove hooks…' : 'Install hooks…'}
        </button>
      </fieldset>
    </div>
  )
}

/** Closes a popover on an outside click or Escape. */
export function useDismiss(open: boolean, anchor: RefObject<HTMLElement | null>, close: () => void) {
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


function Menu<T extends string>({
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
    <fieldset>
      <legend>{label}</legend>
      <select
        class="input"
        aria-label={label}
        value={value}
        onChange={(e) => onChange((e.target as HTMLSelectElement).value as T | '')}
      >
        <option value="">Any</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </fieldset>
  )
}

function usePopover() {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  useDismiss(open, anchor, () => setOpen(false))
  return { open, setOpen, anchor }
}

function FilterButton() {
  const { open, setOpen, anchor } = usePopover()
  const n = (kindFilter.value ? 1 : 0) + (modelFilter.value ? 1 : 0) + (providerFilter.value ? 1 : 0)
  const modelOptions = allModels.value.map((x) => ({ value: x, label: modelLabels.value.get(x) ?? x }))
  return (
    <div class="popover-anchor" ref={anchor}>
      <button class={`btn ghost${n ? ' active' : ''}`} aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconFilter /> Filter{n ? ` · ${n}` : ''}
      </button>
      {open && (
        <div class="popover" role="dialog" aria-label="Filter sessions">
          {(multiProvider.value || providerFilter.value) && (
            <Menu
              label="Tool"
              value={providerFilter.value}
              options={[...new Set([...providersPresent.value, ...(providerFilter.value ? [providerFilter.value] : [])])]
                .sort()
                .map((p) => ({ value: p, label: PROVIDER_LABEL[p] ?? p }))}
              onChange={(v) => (providerFilter.value = v)}
            />
          )}
          <Menu
            label="Kind"
            value={kindFilter.value}
            options={[
              { value: 'interactive', label: 'Interactive (terminal)' },
              { value: 'background', label: 'Background' },
            ]}
            onChange={(v) => (kindFilter.value = v)}
          />
          <Menu
            label="Model"
            value={modelFilter.value}
            options={modelOptions}
            onChange={(v) => (modelFilter.value = v)}
          />
          <Menu
            label="Repository"
            value={dirFilter.value}
            options={allDirs.value.map((x) => ({ value: x, label: x }))}
            onChange={(v) => (dirFilter.value = v)}
          />
        </div>
      )}
    </div>
  )
}

function DisplayButton() {
  const { open, setOpen, anchor } = usePopover()
  return (
    <div class="popover-anchor" ref={anchor}>
      <button class="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconDisplay /> Display
      </button>
      {open && (
        <div class="popover" role="dialog" aria-label="Display options">
          <fieldset>
            <legend>Group by</legend>
            <div class="seg" role="group" aria-label="Group by">
              {(['status', 'repo'] as const).map((g) => (
                <button key={g} class={groupBy.value === g ? 'on' : ''} aria-pressed={groupBy.value === g} onClick={() => (groupBy.value = g)}>
                  {g === 'status' ? 'Status' : 'Repository'}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset>
            <legend>Stale and archived</legend>
            <StaleSelect />
            <label class="check">
              <input type="checkbox" checked={showStale.value} onChange={(e) => (showStale.value = (e.target as HTMLInputElement).checked)} />
              Show stale sessions
            </label>
            <label class="check">
              <input type="checkbox" checked={showArchived.value} onChange={(e) => (showArchived.value = (e.target as HTMLInputElement).checked)} />
              Show archived{archivedCount.value ? ` (${archivedCount.value})` : ''}
            </label>
          </fieldset>
          <fieldset>
            <legend>Columns</legend>
            <div class="col-grid">
              {ALL_COLUMNS.map((c) => (
                <label class="check" key={c.id}>
                  <input
                    type="checkbox"
                    checked={!hiddenColumns.value.includes(c.id)}
                    onChange={(e) => {
                      const on = (e.target as HTMLInputElement).checked
                      hiddenColumns.value = on ? hiddenColumns.value.filter((x) => x !== c.id) : [...hiddenColumns.value, c.id]
                    }}
                  />
                  {c.title}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      )}
    </div>
  )
}

function MoreMenu() {
  const { open, setOpen, anchor } = usePopover()
  const n = visibleIds.value.length
  const run = (f: 'csv' | 'json') => {
    setOpen(false)
    exportRows(rowsFor(visibleIds.value), f)
  }
  return (
    <div class="popover-anchor" ref={anchor}>
      <button class="icon-btn" aria-label="More" title="More" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconMore />
      </button>
      {open && (
        <div class="menu" role="menu">
          <p class="menu-note">
            Export {n} visible session{n === 1 ? '' : 's'}
          </p>
          <button role="menuitem" disabled={!n} onClick={() => run('csv')}>
            Export as CSV
          </button>
          <button role="menuitem" disabled={!n} onClick={() => run('json')}>
            Export as JSON
          </button>
        </div>
      )}
    </div>
  )
}

/** Floating bar for the checked rows. */
export function BulkBar() {
  const sel = checked.value
  if (!sel.size || view.value !== 'sessions') return null
  const ids = [...sel]
  const vis = visibleIds.value
  const hidden = ids.filter((id) => !vis.includes(id)).length
  const ordered = () => [...vis.filter((id) => sel.has(id)), ...ids.filter((id) => !vis.includes(id))]
  return (
    <div class="bulk-bar" role="region" aria-label="Selected sessions">
      <strong class="num">{sel.size} selected</strong>
      {hidden > 0 && <span class="hidden-note">{hidden} hidden by filters</span>}
      <button
        onClick={() => {
          bulkMeta(ids, { archived: true })
          setChecked([]) // the rows leave the view: don't leave a bar for nothing
        }}
      >Archive</button>
      <button
        onClick={() => {
          bulkMeta(ids, { archived: false })
          setChecked([]) // the rows leave the view: don't leave a bar for nothing
        }}
      >Unarchive</button>
      <span class="divider" />
      <button onClick={() => bulkMeta(ids, { pinned: true })}>Pin</button>
      <button onClick={() => bulkMeta(ids, { pinned: false })}>Unpin</button>
      <span class="divider" />
      <button onClick={() => exportRows(rowsFor(ordered()), 'csv')}>CSV</button>
      <button onClick={() => exportRows(rowsFor(ordered()), 'json')}>JSON</button>
      <span class="divider" />
      <button onClick={() => setChecked([])} aria-label="Clear selection" title="Clear (Esc)">
        <IconClose />
      </button>
    </div>
  )
}

function SearchBox() {
  const [focused, setFocused] = useState(false)
  const q = filterText.value.trim()
  const submit = () => void runSearch(filterText.value)
  return (
    <form
      class="search-box"
      role="search"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <span class="search-ico">
        <IconSearch />
      </span>
      <input
        id="search"
        class="input"
        type="search"
        autocomplete="off"
        placeholder="Filter sessions…"
        aria-label="Filter sessions; press Enter to search transcripts"
        value={filterText.value}
        onFocus={() => setFocused(true)}
        onBlur={() => setTimeout(() => setFocused(false), 120)}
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
      {!q && <kbd>/</kbd>}
      {focused && q && !searchResults.value && (
        <div class="search-suggest">
          <button type="submit" onMouseDown={(e) => e.preventDefault()} onClick={submit}>
            <IconSearch />
            <span>
              Search {providersPresent.value.has('opencode') && hasFullTextTerm(q) ? 'Claude Code transcripts' : 'transcripts'} for <span class="q">“{q}”</span>
            </span>
            <kbd>↵</kbd>
          </button>
        </div>
      )}
      {searching.value && <span class="sr-only">Searching</span>}
    </form>
  )
}

function Chip({ k, v, onClear }: { k: string; v: string; onClear: () => void }) {
  return (
    <span class="chip">
      <span class="k">{k}</span> {v}
      <button aria-label={`Remove ${k} filter`} onClick={onClear}>
        <IconClose />
      </button>
    </span>
  )
}

function ActiveChips() {
  const out = []
  if (statusFilter.value.length)
    out.push(<Chip key="s" k="Status" v={statusFilter.value.map((s) => STATUS_LABEL[s]).join(', ')} onClear={() => (statusFilter.value = [])} />)
  if (archivedOnly.value) out.push(<Chip key="a" k="Only" v="archived" onClear={() => (archivedOnly.value = false)} />)
  if (dirFilter.value) out.push(<Chip key="d" k="Repo" v={dirFilter.value} onClear={() => (dirFilter.value = '')} />)
  if (worktreeFilter.value) {
    const name = worktreeFilter.value.split('/').pop() ?? worktreeFilter.value
    out.push(<Chip key="w" k="Worktree" v={name} onClear={() => (worktreeFilter.value = '')} />)
  }
  if (kindFilter.value) out.push(<Chip key="k" k="Kind" v={kindFilter.value} onClear={() => (kindFilter.value = '')} />)
  if (providerFilter.value)
    out.push(<Chip key="p" k="Tool" v={PROVIDER_LABEL[providerFilter.value] ?? providerFilter.value} onClear={() => (providerFilter.value = '')} />)
  if (modelFilter.value) out.push(<Chip key="m" k="Model" v={modelLabels.value.get(modelFilter.value) ?? modelFilter.value} onClear={() => (modelFilter.value = '')} />)
  if (!out.length) return null
  return (
    <div class="chips">
      {out}
      {out.length > 1 && (
        <button class="link-btn small" onClick={clearFilters}>
          Clear all
        </button>
      )}
    </div>
  )
}

/** The Sessions view's toolbar: title, search, filters, display. */
export function Toolbar() {
  const n = visibleIds.value.length
  return (
    <header class="toolbar">
      <h2>
        Sessions <span class="num">{n}</span>
      </h2>
      <SearchBox />
      <ActiveChips />
      <span class="spacer" />
      {meta.value?.indexing && meta.value.indexing.done < meta.value.indexing.total && (
        <span class="faint small">
          Indexing {meta.value.indexing.done}/{meta.value.indexing.total}
        </span>
      )}
      <FilterButton />
      <DisplayButton />
      <MoreMenu />
    </header>
  )
}

/** App mark: a radar that has just swept past a session. Static markup, no user data. */
const LOGO_FULL = logoSvg('lf', false)
const LOGO_SMALL = logoSvg('ls', true)
export function Logo() {
  // The detailed mark when there's room; the simplified one in the icon-only sidebar.
  return (
    <span class="logo" aria-hidden="true">
      <span class="logo-full" dangerouslySetInnerHTML={{ __html: LOGO_FULL }} />
      <span class="logo-small" dangerouslySetInnerHTML={{ __html: LOGO_SMALL }} />
    </span>
  )
}

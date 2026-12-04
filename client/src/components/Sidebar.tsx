import type { ComponentChildren } from 'preact'
import { useRef, useState } from 'preact/hooks'
import type { DerivedStatus } from '../../../shared/types.ts'
import { STATUS_LABEL, compact, shortPath } from '../format.ts'
import {
  archivedCount,
  archivedOnly,
  connection,
  dirCounts,
  dirFilter,
  home,
  meta,
  rows,
  showStale,
  sidebarCollapsed,
  statusCounts,
  statusFilter,
  view,
  type View,
} from '../store.ts'
import { Logo, Settings, useDismiss } from './Header.tsx'
import {
  IconAll,
  IconArchive,
  IconGear,
  IconRepo,
  IconSessions,
  IconSidebar,
  IconUsage,
  IconWorktree,
  StatusGlyph,
} from './Icons.tsx'

function NavItem({
  on,
  icon,
  label,
  count,
  hot,
  onClick,
  title,
}: {
  on: boolean
  icon: ComponentChildren
  label: string
  count?: number
  hot?: boolean
  onClick: () => void
  title?: string
}) {
  return (
    <button class={`nav-item${on ? ' on' : ''}`} aria-current={on ? 'page' : undefined} onClick={onClick} title={title ?? label}>
      <span class="ico">{icon}</span>
      <span class="lbl">{label}</span>
      {count != null && count > 0 && <span class={`nav-count${hot ? ' hot' : ''}`}>{count}</span>}
    </button>
  )
}

const SCOPES: DerivedStatus[] = ['needs_you', 'working', 'idle', 'recent', 'stale']

export function Sidebar() {
  const v = view.value
  const counts = statusCounts.value
  const sf = statusFilter.value
  const inSessions = v === 'sessions'
  const scopeAll = inSessions && !sf.length && !archivedOnly.value
  const m = meta.value
  const conn = connection.value
  const [settingsOpen, setSettingsOpen] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  useDismiss(settingsOpen, anchor, () => setSettingsOpen(false))

  const go = (next: View) => (view.value = next)
  const scope = (s: DerivedStatus | 'all' | 'archived') => {
    view.value = 'sessions'
    archivedOnly.value = s === 'archived'
    statusFilter.value = s === 'all' || s === 'archived' ? [] : sf.length === 1 && sf[0] === s ? [] : [s]
    if (s === 'stale') showStale.value = true
  }
  const total = [...rows.value.values()].filter((r) => r.status !== 'stale' && !r.archived).length
  const hasBackground = [...rows.value.values()].some((r) => r.kind === 'background' && r.status !== 'stale')
  const repos = dirCounts.value.filter(([, n]) => n > 0).slice(0, 8)

  return (
    <nav class="sidebar" aria-label="Navigation">
      <div class="side-head">
        <h1 class="brand">
          <Logo />
          <span class="brand-name">Claude Manager</span>
        </h1>
        <button
          class="icon-btn collapse-btn"
          aria-label={sidebarCollapsed.value ? 'Expand sidebar' : 'Collapse sidebar'}
          title={sidebarCollapsed.value ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={() => (sidebarCollapsed.value = !sidebarCollapsed.value)}
        >
          <IconSidebar />
        </button>
      </div>

      <div class="nav">
        <NavItem on={inSessions} icon={<IconSessions />} label="Sessions" count={total} onClick={() => go('sessions')} />
        <NavItem on={v === 'usage'} icon={<IconUsage />} label="Usage" onClick={() => go('usage')} />
        <NavItem on={v === 'worktrees'} icon={<IconWorktree />} label="Worktrees" onClick={() => go('worktrees')} />
      </div>

      <div class="nav">
        <div class="nav-title">Status</div>
        <NavItem on={scopeAll} icon={<IconAll />} label="All open and recent" onClick={() => scope('all')} />
        {SCOPES.map((s) => (
          <NavItem
            key={s}
            on={inSessions && sf.length === 1 && sf[0] === s && !archivedOnly.value}
            icon={<StatusGlyph status={s} still />}
            label={STATUS_LABEL[s]}
            count={counts[s] ?? 0}
            hot={s === 'needs_you' && (counts[s] ?? 0) > 0}
            onClick={() => scope(s)}
          />
        ))}
        {archivedCount.value > 0 && (
          <NavItem
            on={inSessions && archivedOnly.value}
            icon={<IconArchive />}
            label="Archived"
            count={archivedCount.value}
            onClick={() => scope('archived')}
          />
        )}
      </div>

      {repos.length > 0 && (
        <div class="nav">
          <div class="nav-title">Repositories</div>
          {repos.map(([k, n]) => (
            <NavItem
              key={k}
              on={inSessions && dirFilter.value === k}
              icon={<IconRepo />}
              label={shortPath(k, home.value)}
              count={n}
              title={`Only sessions in ${k}`}
              onClick={() => {
                view.value = 'sessions'
                dirFilter.value = dirFilter.value === k ? '' : k
              }}
            />
          ))}
        </div>
      )}

      <div class="side-foot">
        <div class="side-foot-row">
          <span class={`health ${conn === 'live' ? 'ok' : 'bad'}`} title={`Connection to the local server: ${conn}`}>
            <span class="dot" aria-hidden="true" />
            <span class="hide-collapsed">{conn === 'live' ? 'Live' : conn}</span>
          </span>
          {m && (
            <span class="hide-collapsed" title="Tokens across all sessions since local midnight">
              · {compact(m.tokensToday)} today
            </span>
          )}
        </div>
        {m && (m.daemon?.running || hasBackground) && (
          <div class="side-foot-row hide-collapsed">
            <span
              class={`health ${m.daemon?.running ? 'ok' : ''}`}
              title={`Claude Code's background-session daemon (runs claude --bg sessions): ${m.daemon?.detail ?? 'unknown'}`}
            >
              <span class="dot" aria-hidden="true" /> Background daemon {m.daemon?.running ? 'on' : 'off'}
            </span>
          </div>
        )}
        <div class="popover-anchor" ref={anchor}>
          <button class="nav-item" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(!settingsOpen)} title="Settings">
            <span class="ico">
              <IconGear />
            </span>
            <span class="lbl">Settings</span>
          </button>
          {settingsOpen && <Settings onClose={() => setSettingsOpen(false)} />}
        </div>
      </div>
    </nav>
  )
}

import { effect } from '@preact/signals'
import { render } from 'preact'
import { useEffect } from 'preact/hooks'
import { launchConfirm, primaryLaunch, setMeta } from './actions.ts'
import { Drawer } from './components/Drawer.tsx'
import { logoSvg } from './logo.ts'
import { HooksModal, LaunchConfirmDialog, Toast, hooksModal } from './components/Dialogs.tsx'
import { BulkBar, Toolbar } from './components/Header.tsx'
import { Sidebar } from './components/Sidebar.tsx'
import { SearchResults } from './components/SearchResults.tsx'
import { SessionTable } from './components/Table.tsx'
import { UsageView } from './components/Usage.tsx'
import { WorktreesView } from './components/Worktrees.tsx'
import {
  checked,
  connection,
  drawerId,
  keyboardNav,
  loadInitial,
  rows,
  selectedId,
  setChecked,
  sidebarCollapsed,
  statusCounts,
  toggleChecked,
  view,
  visibleIds,
} from './store.ts'
import './styles.css'

// Tab title and favicon carry the needs-you count, so it shows from other tabs.
let lastFavicon = -1
effect(() => {
  const n = statusCounts.value.needs_you ?? 0
  document.title = n ? `(${n}) Claude Manager` : 'Claude Manager'
  if (n === lastFavicon) return
  lastFavicon = n
  const c = document.createElement('canvas')
  c.width = c.height = 64
  const g = c.getContext('2d')
  if (!g) return
  const img = new Image()
  img.onload = () => {
    g.clearRect(0, 0, 64, 64)
    g.drawImage(img, 0, 0, 64, 64)
    if (n) {
      g.fillStyle = '#e0a000'
      g.strokeStyle = '#ffffff'
      g.lineWidth = 3
      g.beginPath()
      g.arc(46, 18, 16, 0, Math.PI * 2)
      g.stroke()
      g.fill()
      g.fillStyle = '#1a1a1a'
      g.font = 'bold 22px system-ui, sans-serif'
      g.textAlign = 'center'
      g.textBaseline = 'middle'
      g.fillText(n > 9 ? '9+' : String(n), 46, 19)
    }
    const link = document.getElementById('favicon') as HTMLLinkElement | null
    if (link) link.href = c.toDataURL('image/png')
  }
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(logoSvg('fv', true, 64, true))}`
})

function isTyping(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null
  // Checkboxes (row selection) keep the shortcuts working.
  const toggle = t instanceof HTMLInputElement && (t.type === 'checkbox' || t.type === 'radio')
  return !!t && !toggle && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
}

function useKeyboard() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (launchConfirm.value || hooksModal.value) return
      if (e.key === 'Escape') {
        // One thing at a time: the drawer first, then the selection.
        if (drawerId.value) drawerId.value = null
        else if (checked.value.size && !isTyping(e) && view.value === 'sessions') setChecked([])
        return
      }
      if (isTyping(e) || view.value !== 'sessions') return
      if (['j', 'k', 'ArrowDown', 'ArrowUp'].includes(e.key)) keyboardNav.value = true
      const ids = visibleIds.value
      const cur = selectedId.value ? ids.indexOf(selectedId.value) : -1
      const sel = selectedId.value ? rows.value.get(selectedId.value) : undefined
      switch (e.key) {
        case '/':
          e.preventDefault()
          document.getElementById('search')?.focus()
          break
        case 'j':
        case 'ArrowDown':
          if (!ids.length) return
          e.preventDefault()
          selectedId.value = ids[Math.min(ids.length - 1, cur + 1)]
          if (drawerId.value) drawerId.value = selectedId.value
          break
        case 'k':
        case 'ArrowUp':
          if (!ids.length) return
          e.preventDefault()
          selectedId.value = ids[Math.max(0, cur - 1)]
          if (drawerId.value) drawerId.value = selectedId.value
          break
        case 'Enter':
          if (sel) drawerId.value = sel.sessionId
          break
        case 'r':
          if (sel) primaryLaunch(sel)
          break
        case 'p':
          if (sel) void setMeta(sel, { pinned: !sel.pinned })
          break
        case 'x':
          if (sel) toggleChecked(sel.sessionId)
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

function App() {
  useKeyboard()
  useEffect(() => {
    void loadInitial()
  }, [])
  if (connection.value === 'unauthorised')
    return (
      <main class="gate">
        <h1>Not signed in</h1>
        <p>
          Open the link printed by <code>claude-manager</code> in your terminal. It carries a one-time token that signs
          this browser in.
        </p>
      </main>
    )
  return (
    <div class={`app${drawerId.value ? ' with-drawer' : ''}${sidebarCollapsed.value ? ' collapsed' : ''}`}>
      <Sidebar />
      <div class="content">
        {view.value === 'sessions' && <Toolbar />}
        <main class="main">
          {view.value === 'usage' ? (
            <UsageView />
          ) : view.value === 'worktrees' ? (
            <WorktreesView />
          ) : (
            <>
              <SearchResults />
              <SessionTable />
            </>
          )}
        </main>
      </div>
      <Drawer />
      <BulkBar />
      <LaunchConfirmDialog />
      <HooksModal />
      <Toast />
    </div>
  )
}

render(<App />, document.getElementById('app')!)

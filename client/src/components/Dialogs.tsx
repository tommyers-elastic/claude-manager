import { signal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { launchConfirm, runLaunch } from '../actions.ts'
import { api, copyText } from '../api.ts'
import { bytes } from '../format.ts'
import { meta, showToast, toast } from '../store.ts'

export const hooksModal = signal(false)

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    ref.current?.querySelector<HTMLElement>('[data-autofocus], button')?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      prev?.focus()
    }
  }, [])
  return (
    <div class="overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div class="modal" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  )
}

export function LaunchConfirmDialog() {
  const c = launchConfirm.value
  if (!c) return null
  const r = c.row
  const close = () => (launchConfirm.value = null)
  const iterm = meta.value?.config.terminal === 'iterm'
  return (
    <Modal title="This session is already open" onClose={close}>
      <p>
        It's running in another terminal (pid {r.pid ?? 'unknown'}
        {c.tty ? `, ${c.tty}` : ''}). Resuming it here would make two processes write the same transcript, which can
        lose messages.
      </p>
      <p class="muted small">
        Fork starts a new session from a copy of this conversation in a new terminal. The original is untouched. The
        transcript is {bytes(r.transcriptBytes)}.
      </p>
      <div class="modal-actions">
        {iterm && (
          <button
            class="btn primary"
            data-autofocus
            onClick={() => {
              close()
              void runLaunch(r, 'focus')
            }}
          >
            Focus its terminal
          </button>
        )}
        <button
          class={`btn${iterm ? '' : ' primary'}`}
          data-autofocus={iterm ? undefined : true}
          onClick={() => {
            close()
            void runLaunch(r, 'fork')
          }}
        >
          Fork into new terminal
        </button>
        <button class="btn" onClick={close}>
          Cancel
        </button>
      </div>
    </Modal>
  )
}

export function HooksModal() {
  const [state, setState] = useState<{ installed: boolean; settingsPath: string; diff: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const open = hooksModal.value
  useEffect(() => {
    if (!open) return
    setState(null)
    setError(null)
    api.hooks().then(setState, (e: Error) => setError(e.message))
  }, [open])
  if (!open) return null
  const close = () => (hooksModal.value = false)
  const act = async (install: boolean) => {
    setBusy(true)
    try {
      const res = install ? await api.installHooks() : await api.uninstallHooks()
      showToast(res.message + (res.backupPath ? ` Backup: ${res.backupPath}` : ''))
      if (res.ok) close()
      else setError(res.message)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={state?.installed ? 'Remove hooks' : 'Install hooks'} onClose={close}>
      <p class="small">
        Hooks make Claude Code tell this app about session events as they happen, instead of waiting for the next poll.
        They only report; they never allow or block anything. Your existing hooks are kept, the file is backed up first,
        and the added entries are tagged so removal takes out only them.
      </p>
      {error && <p class="note error">{error}</p>}
      {!state && !error && <p class="muted">Loading preview…</p>}
      {state && (
        <>
          <p class="small muted">
            Changes to <code>{state.settingsPath}</code>:
          </p>
          <pre class="diff">
            {state.diff.split('\n').map((line, i) => (
              <span key={i} class={line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : ''}>
                {line + '\n'}
              </span>
            ))}
          </pre>
        </>
      )}
      <div class="modal-actions">
        {state && (
          <button class={`btn ${state.installed ? 'danger' : 'primary'}`} disabled={busy} onClick={() => act(!state.installed)}>
            {state.installed ? 'Remove hooks' : 'Install hooks'}
          </button>
        )}
        <button class="btn" onClick={close}>
          Cancel
        </button>
      </div>
    </Modal>
  )
}

export function Toast() {
  const t = toast.value
  if (!t) return null
  return (
    <div class="toast" role="status" aria-live="polite">
      <span>{t.text}</span>
      {t.command && (
        <span class="toast-cmd">
          <code>{t.command}</code>
          <button
            class="btn"
            onClick={async () => {
              await copyText(t.command!)
              showToast('Command copied')
            }}
          >
            Copy
          </button>
        </span>
      )}
      <button class="icon-btn" aria-label="Dismiss" onClick={() => (toast.value = null)}>
        ×
      </button>
    </div>
  )
}

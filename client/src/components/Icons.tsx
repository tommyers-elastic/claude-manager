import type { DerivedStatus } from '../../../shared/types.ts'

// A small hand-drawn set: 16px, 1.5px strokes, currentColor.

const P = { fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' } as const

function I({ children, size = 16 }: { children: preact.ComponentChildren; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {children}
    </svg>
  )
}

export const IconSessions = () => (
  <I>
    <rect x="2" y="2.5" width="12" height="11" rx="2" {...P} />
    <path d="M5 6h6M5 9h4" {...P} />
  </I>
)
export const IconUsage = () => (
  <I>
    <path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5" {...P} />
  </I>
)
export const IconWorktree = () => (
  <I>
    <circle cx="4.5" cy="3.5" r="1.5" {...P} />
    <circle cx="4.5" cy="12.5" r="1.5" {...P} />
    <circle cx="11.5" cy="6" r="1.5" {...P} />
    <path d="M4.5 5v6M11.5 7.5c0 2.5-2 3-5 3.5" {...P} />
  </I>
)
export const IconSearch = () => (
  <I size={14}>
    <circle cx="7" cy="7" r="4.5" {...P} />
    <path d="M10.5 10.5 14 14" {...P} />
  </I>
)
export const IconGear = () => (
  <I>
    <circle cx="8" cy="8" r="2.2" {...P} />
    <path
      d="M8 1.8v1.6M8 12.6v1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M1.8 8h1.6M12.6 8h1.6M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"
      {...P}
    />
  </I>
)
export const IconSidebar = () => (
  <I>
    <rect x="2" y="2.5" width="12" height="11" rx="2" {...P} />
    <path d="M6 2.5v11" {...P} />
  </I>
)
export const IconPin = ({ filled }: { filled?: boolean }) => (
  <I size={14}>
    <path d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6 6 2ZM8 8.5V14" {...P} fill={filled ? 'currentColor' : 'none'} />
  </I>
)
export const IconMore = () => (
  <I>
    <circle cx="3.5" cy="8" r="1.1" fill="currentColor" />
    <circle cx="8" cy="8" r="1.1" fill="currentColor" />
    <circle cx="12.5" cy="8" r="1.1" fill="currentColor" />
  </I>
)
export const IconPencil = () => (
  <I size={14}>
    <path d="M10.5 2.5 13.5 5.5 5.5 13.5H2.5V10.5L10.5 2.5Z" {...P} />
  </I>
)
export const IconClose = () => (
  <I>
    <path d="M4 4l8 8M12 4l-8 8" {...P} />
  </I>
)
export const IconFilter = () => (
  <I size={14}>
    <path d="M2 3.5h12M4.5 8h7M7 12.5h2" {...P} />
  </I>
)
export const IconDisplay = () => (
  <I size={14}>
    <path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7" {...P} />
    <circle cx="10.5" cy="4.5" r="1.5" {...P} />
    <circle cx="5.5" cy="11.5" r="1.5" {...P} />
  </I>
)
export const IconCheck = () => (
  <I size={14}>
    <path d="M3 8.5 6.5 12 13 4.5" {...P} />
  </I>
)
export const IconAll = () => (
  <I>
    <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" {...P} />
    <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" {...P} />
    <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" {...P} />
    <rect x="9" y="9" width="4.5" height="4.5" rx="1" {...P} />
  </I>
)
export const IconArchive = () => (
  <I>
    <rect x="2" y="3" width="12" height="3" rx="1" {...P} />
    <path d="M3 6v6.5a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V6M6.5 9h3" {...P} />
  </I>
)
export const IconRepo = () => (
  <I size={14}>
    <path d="M3.5 2.5h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8zM3.5 2.5v11M6 5.5h4" {...P} />
  </I>
)

/** Status as a 14px glyph: the one signal every row leads with. `still` swaps the working spinner for a dot. */
export function StatusGlyph({ status, still }: { status: DerivedStatus; still?: boolean }) {
  const cls = `glyph g-${status}`
  switch (status) {
    case 'working':
      if (still)
        return (
          <svg class={cls} viewBox="0 0 14 14" aria-hidden="true">
            <circle class="core" cx="7" cy="7" r="4" />
          </svg>
        )
      return (
        <svg class={cls} viewBox="0 0 14 14" aria-hidden="true">
          <circle class="track" cx="7" cy="7" r="5" />
          <path class="arc" d="M7 2a5 5 0 0 1 5 5" />
        </svg>
      )
    case 'needs_you':
      return (
        <svg class={cls} viewBox="0 0 14 14" aria-hidden="true">
          <circle class="halo" cx="7" cy="7" r="7" />
          <circle class="core" cx="7" cy="7" r="4" />
        </svg>
      )
    case 'idle':
      return (
        <svg class={cls} viewBox="0 0 14 14" aria-hidden="true">
          <circle class="core" cx="7" cy="7" r="4" />
        </svg>
      )
    case 'failed':
    case 'stopped':
      return (
        <svg class={cls} viewBox="0 0 14 14" aria-hidden="true">
          <rect class="core" x="3" y="3" width="8" height="8" rx="2" />
        </svg>
      )
    default:
      return (
        <svg class={cls} viewBox="0 0 14 14" aria-hidden="true">
          <circle class="ring" cx="7" cy="7" r="4.2" />
        </svg>
      )
  }
}

// App mark: a radar sweep that has just passed a Claude session, with earlier
// ones fading. Built as an SVG string so the sidebar and the favicon share it.
//
// The splat is the Claude symbol from Wikimedia Commons (Claude_AI_symbol.svg,
// CC0). It is Anthropic's trademark; this project is unofficial.
const SPLAT =
  'm19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z'
const CLAUDE = '#d97757'
const INK = '#8ff0c0'

const pt = (a: number, r: number): [number, number] => [64 + r * Math.cos((a * Math.PI) / 180), 64 + r * Math.sin((a * Math.PI) / 180)]
const n = (v: number) => v.toFixed(1)

function splat(a: number, r: number, scale: number, opacity: number, bloom: number, id: string) {
  const [x, y] = pt(a, r)
  const t = `translate(${n(x)} ${n(y)}) scale(${scale}) translate(-50 -50)`
  return (
    (bloom ? `<path transform="${t}" d="${SPLAT}" fill="${CLAUDE}" filter="url(#${id}b)" opacity="${bloom}"/>` : '') +
    `<path transform="${t}" d="${SPLAT}" fill="${CLAUDE}" opacity="${opacity}"/>`
  )
}

/** `simple` drops the fine detail (ticks, crosshair, shadow, the faintest blip) for small sizes; `tab` also bolds the sweep and splat for 16px. */
export function logoSvg(id: string, simple: boolean, size?: number, tab = false): string {
  const [ax, ay] = pt(-18, 47)
  const [bx, by] = pt(-104, 47)
  let ticks = ''
  if (!simple) {
    for (let i = 0; i < 36; i++) {
      const [x1, y1] = pt(i * 10, i % 3 ? 47 : 44.5)
      const [x2, y2] = pt(i * 10, 49.5)
      ticks += `<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}" stroke="${INK}" stroke-width="1" opacity="${i % 3 ? 0.18 : 0.32}"/>`
    }
  }
  const rings = (simple ? [24, 47] : [16, 32, 47]).map((r) => `<circle cx="64" cy="64" r="${r}" fill="none" stroke="${INK}" stroke-width="${simple ? 2 : 1.1}" opacity="${simple ? 0.3 : 0.2}"/>`).join('')
  const cross = simple ? '' : `<path d="M64 17V111M17 64H111" stroke="${INK}" stroke-width="1" opacity=".13"/>`
  const blips = simple
    ? splat(-48, 31, tab ? 0.5 : 0.36, 1, 0.9, id) + splat(158, 26, 0.34, 0.4, 0, id)
    : splat(-48, 31, 0.28, 1, 0.95, id) + splat(158, 26, 0.32, 0.34, 0.2, id) + splat(98, 34, 0.25, 0.16, 0, id)
  const dim = size ? ` width="${size}" height="${size}"` : ''
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"${dim} aria-hidden="true">` +
    `<defs>` +
    `<linearGradient id="${id}r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#6b665f"/><stop offset=".5" stop-color="#3a3632"/><stop offset="1" stop-color="#171412"/></linearGradient>` +
    `<radialGradient id="${id}f" cx=".5" cy=".5" r=".6"><stop offset="0" stop-color="#1c2a25"/><stop offset="1" stop-color="#0b100e"/></radialGradient>` +
    `<linearGradient id="${id}w" gradientUnits="userSpaceOnUse" x1="106" y1="40" x2="52" y2="16"><stop offset="0" stop-color="${INK}" stop-opacity=".55"/><stop offset="1" stop-color="${INK}" stop-opacity="0"/></linearGradient>` +
    `<filter id="${id}b" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="5"/></filter>` +
    `<filter id="${id}s" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="1.2"/></filter>` +
    (simple ? '' : `<filter id="${id}d" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#000" flood-opacity=".45"/></filter>`) +
    `</defs>` +
    `<circle cx="64" cy="64" r="58" fill="url(#${id}r)"${simple ? '' : ` filter="url(#${id}d)"`}/>` +
    `<circle cx="64" cy="64" r="52.5" fill="#000" opacity=".5"/><circle cx="64" cy="64" r="51" fill="url(#${id}f)"/>` +
    rings + cross + ticks +
    `<path d="M64 64L${n(ax)} ${n(ay)}A47 47 0 0 0 ${n(bx)} ${n(by)}Z" fill="url(#${id}w)"/>` +
    `<path d="M64 64L${n(ax)} ${n(ay)}" stroke="${INK}" stroke-width="${tab ? 7 : simple ? 5 : 2.6}" stroke-linecap="round" filter="url(#${id}s)" opacity=".9"/>` +
    `<path d="M64 64L${n(ax)} ${n(ay)}" stroke="${INK}" stroke-width="${simple ? 3 : 1.2}" stroke-linecap="round"/>` +
    blips +
    `<circle cx="64" cy="64" r="${simple ? 5 : 3.2}" fill="${INK}" opacity=".9"/>` +
    `</svg>`
  )
}

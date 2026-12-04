import type { ComponentChildren, JSX } from 'preact'
import { safeHttpUrl } from '../actions.ts'

// A small Markdown subset for transcript text: paragraphs, headings, lists,
// quotes, fenced code, tables, rules, and inline code / bold / italic / links.
// Builds elements directly (never innerHTML), and only http(s) links survive.

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\s][^*\n]*\*|\b_[^_\s][^_\n]*_\b)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g

function inline(text: string, key = 0): ComponentChildren[] {
  const out: ComponentChildren[] = []
  let last = 0
  let m: RegExpExecArray | null
  const re = new RegExp(INLINE.source, 'g')
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const k = `${key}-${m.index}`
    const [all, code, strong, em, link, bare] = m
    if (code) out.push(<code key={k}>{code.slice(1, -1)}</code>)
    else if (strong) out.push(<strong key={k}>{inline(strong.slice(2, -2), key + 1)}</strong>)
    else if (em) out.push(<em key={k}>{inline(em.slice(1, -1), key + 1)}</em>)
    else if (link) {
      const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(link)!
      const href = safeHttpUrl(lm[2])
      out.push(
        href ? (
          <a key={k} href={href} target="_blank" rel="noreferrer noopener">
            {lm[1]}
          </a>
        ) : (
          lm[1]
        ),
      )
    } else if (bare) {
      const href = safeHttpUrl(bare)
      out.push(
        href ? (
          <a key={k} href={href} target="_blank" rel="noreferrer noopener">
            {bare}
          </a>
        ) : (
          bare
        ),
      )
    } else out.push(all)
    last = m.index + all.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const isTableRow = (l: string) => /^\s*\|.*\|\s*$/.test(l)
const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l)
const cells = (l: string) =>
  l
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim())

export function Markdown({ text, class: cls }: { text: string; class?: string }) {
  const lines = text.split('\n')
  const blocks: JSX.Element[] = []
  let i = 0
  let para: string[] = []
  const flush = () => {
    if (para.length) blocks.push(<p key={blocks.length}>{inline(para.join(' '), blocks.length)}</p>)
    para = []
  }
  while (i < lines.length) {
    const line = lines[i]
    const fence = /^\s*(```|~~~)/.exec(line)
    if (fence) {
      flush()
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) body.push(lines[i++])
      i++
      blocks.push(
        <pre key={blocks.length} class="md-code">
          <code>{body.join('\n')}</code>
        </pre>,
      )
      continue
    }
    if (!line.trim()) {
      flush()
      i++
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      flush()
      blocks.push(
        <p key={blocks.length} class={`md-h md-h${Math.min(h[1].length, 3)}`}>
          {inline(h[2], blocks.length)}
        </p>,
      )
      i++
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush()
      blocks.push(<hr key={blocks.length} />)
      i++
      continue
    }
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flush()
      const head = cells(line)
      i += 2
      const body: string[][] = []
      while (i < lines.length && isTableRow(lines[i])) body.push(cells(lines[i++]))
      const k = blocks.length
      blocks.push(
        <div key={k} class="md-table">
          <table>
            <thead>
              <tr>
                {head.map((c, j) => (
                  <th key={j}>{inline(c, k * 100 + j)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {body.map((r, ri) => (
                <tr key={ri}>
                  {r.map((c, j) => (
                    <td key={j}>{inline(c, k * 1000 + ri * 50 + j)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
      continue
    }
    if (/^\s*>/.test(line)) {
      flush()
      const q: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''))
      blocks.push(
        <blockquote key={blocks.length}>
          <Markdown text={q.join('\n')} />
        </blockquote>,
      )
      continue
    }
    const li = LIST.exec(line)
    if (li) {
      flush()
      const ordered = /\d/.test(li[2])
      const items: { depth: number; text: string }[] = []
      while (i < lines.length) {
        const m = LIST.exec(lines[i])
        if (m) {
          items.push({ depth: Math.min(3, Math.floor(m[1].replace(/\t/g, '  ').length / 2)), text: m[3] })
          i++
        } else if (lines[i].trim() && /^\s+/.test(lines[i]) && items.length) {
          items[items.length - 1].text += ' ' + lines[i++].trim() // continuation line
        } else break
      }
      const k = blocks.length
      const Tag = ordered ? 'ol' : 'ul'
      blocks.push(
        <Tag key={k}>
          {items.map((it, j) => (
            <li key={j} class={it.depth ? `d${it.depth}` : undefined}>
              {inline(it.text, k * 100 + j)}
            </li>
          ))}
        </Tag>,
      )
      continue
    }
    para.push(line.trim())
    i++
  }
  flush()
  return <div class={`md${cls ? ` ${cls}` : ''}`}>{blocks}</div>
}

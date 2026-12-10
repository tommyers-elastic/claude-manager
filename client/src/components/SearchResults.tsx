import type { JSX } from 'preact'
import { exactTime, hasFullTextTerm, relTime } from '../format.ts'
import { drawerId, filterText, now, providersPresent, rows, searchError, searchResults, searching, selectedId } from '../store.ts'

/**
 * The server marks matches with <mark>…</mark>. Render only those as elements;
 * everything else is text, so nothing from a transcript is ever parsed as HTML.
 */
export function Highlighted({ text }: { text: string }) {
  const parts: (string | JSX.Element)[] = []
  const re = /<mark>([\s\S]*?)<\/mark>/g
  let last = 0
  let m: RegExpExecArray | null
  let i = 0
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    parts.push(<mark key={i++}>{m[1]}</mark>)
    last = re.lastIndex
  }
  if (last < text.length) parts.push(text.slice(last))
  return <>{parts}</>
}

export function SearchResults() {
  const hits = searchResults.value
  if (hits == null) return null
  return (
    <section class="search-results" aria-label="Transcript search results">
      <div class="sr-head">
        <strong>Transcript search</strong>
        <span class="muted small">
          {searching.value ? 'Searching…' : `${hits.length} session${hits.length === 1 ? '' : 's'}`}
        </span>
        {providersPresent.value.has('opencode') && hasFullTextTerm(filterText.value) && (
          <span class="faint small" title="Transcript text is searched for Claude Code only. opencode sessions still match the filter box on title, summary, first prompt, directory, branch and id.">
            Claude Code sessions only
          </span>
        )}
        <span class="spacer" />
        <button class="link-btn" onClick={() => (searchResults.value = null)}>
          Close
        </button>
      </div>
      {searchError.value && <p class="note error">{searchError.value}</p>}
      {hits.length === 0 && !searching.value && !searchError.value && <p class="muted">No matches.</p>}
      <ol class="sr-list">
        {hits.map((h) => {
          const row = rows.value.get(h.sessionId)
          return (
            <li key={h.sessionId}>
              <button
                class="sr-item"
                onClick={() => {
                  selectedId.value = h.sessionId
                  drawerId.value = h.sessionId
                }}
              >
                <span class="sr-title">
                  <span class="label-text">{row?.userLabel ?? h.label}</span>
                  <span class="muted small">
                    {h.cwd} · <span title={exactTime(h.best.at)}>{relTime(h.best.at, now.value)}</span>
                    {h.hits > 1 && ` · ${h.hits - 1} more hit${h.hits === 2 ? '' : 's'}`}
                  </span>
                </span>
                <span class="sr-snippet">
                  <span class="muted">{h.best.role}: </span>
                  <Highlighted text={h.best.snippet} />
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

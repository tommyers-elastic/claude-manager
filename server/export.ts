// Markdown export of one session's conversation: prompts, replies, tool calls
// (one line each, no tool output) and compactions. Streams the transcript line
// by line so large files don't load into memory. Text that looks like a
// credential is redacted, as for the search index, since exports get shared.

import fs from 'node:fs'
import readline from 'node:readline'
import type { SessionRow } from '../shared/types.ts'
import { redact } from './indexer.ts'
import { parseLine, renderEntry } from './parse.ts'

/** Longest run of backticks in `s`, so a fence can always be longer. */
const fenceFor = (s: string) => '`'.repeat(Math.max(3, ...(s.match(/`+/g) ?? []).map((m) => m.length + 1)))

export async function* exportMarkdown(row: SessionRow): AsyncGenerator<string> {
  const title = row.userLabel ?? row.label
  yield `# ${title.replace(/\s+/g, ' ')}\n\n`
  const facts: [string, string | null][] = [
    ['Session', row.sessionId],
    ['Directory', row.cwd],
    ['Branch', row.gitBranch],
    ['Model', row.model],
    ['Started', row.startedAt],
    ['Last activity', row.lastActivityAt],
  ]
  for (const [k, v] of facts) if (v) yield `- **${k}:** \`${v.replace(/`/g, "'")}\`\n`
  yield `\n_Exported by Claude Manager. Tool calls are summarised and tool output is omitted. Text that looked like a credential is shown as [redacted]._\n`

  const rl = readline.createInterface({ input: fs.createReadStream(row.transcriptPath, { encoding: 'utf8' }), crlfDelay: Infinity })
  let lastRole = ''
  for await (const line of rl) {
    const e = parseLine(line)
    if (!e || e.isSidechain) continue
    for (const m of renderEntry(e, true)) {
      const text = redact(m.text)
      if (m.role === 'tool') {
        if (lastRole !== 'tool') yield '\n'
        yield `> 🔧 ${text.replace(/\s+/g, ' ').slice(0, 300)}\n`
      } else if (m.role === 'system') {
        yield `\n---\n\n_${text}${m.at ? ` · ${m.at}` : ''}_\n\n---\n`
      } else if (m.role === 'user') {
        const f = fenceFor(text)
        yield `\n## You${m.at ? ` · ${m.at}` : ''}\n\n${f}text\n${text}\n${f}\n`
      } else {
        // Assistant text is already Markdown.
        yield `${lastRole === 'assistant' ? '' : `\n## Claude${m.at ? ` · ${m.at}` : ''}\n`}\n${text}\n`
      }
      lastRole = m.role
    }
  }
}

export function exportFilename(row: SessionRow): string {
  const slug = (row.userLabel ?? row.label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'session'
  return `${slug}-${row.sessionId.slice(0, 8)}.md`
}

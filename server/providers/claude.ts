// Claude Code: live state from `claude agents --json`, reopened with `claude --resume`.
// Ingestion (JSONL transcripts) lives in indexer.ts and parse.ts.

import type { SessionRow } from '../../shared/types.ts'
import { claudeVersion, pollAgents } from '../live.ts'
import { SAFE_PATH, shellQuote } from '../shell.ts'
import { UUID_RE } from './ids.ts'
import type { Provider } from './types.ts'

/** Sessions under a non-default config root need CLAUDE_CONFIG_DIR to be found. */
function envPrefix(row: SessionRow, defaultRoot: string): string | null {
  if (!row.configRoot || row.configRoot === defaultRoot) return ''
  return SAFE_PATH.test(row.configRoot) ? `CLAUDE_CONFIG_DIR=${shellQuote(row.configRoot)} ` : null
}

export const claude: Provider = {
  id: 'claude',
  name: 'Claude Code',
  actions: new Set(['resume', 'fork', 'focus', 'attach']),
  multiClient: false,

  // The CLI reads one config root; with several, ask each.
  poll: async (roots) => (roots.length > 1 ? (await Promise.all(roots.map((r) => pollAgents(r)))).flat() : pollAgents()),

  command(row, action, defaultRoot) {
    if (!UUID_RE.test(row.sessionId)) return null
    const env = envPrefix(row, defaultRoot)
    if (env === null) return null
    if (action === 'attach') {
      if (!row.bgId || !/^[\w-]{1,128}$/.test(row.bgId)) return null
      return `${env}claude attach ${row.bgId}`
    }
    if (action === 'focus') return null
    if (!row.cwd || !SAFE_PATH.test(row.cwd)) return null
    const fork = action === 'fork' ? ' --fork-session' : ''
    return `cd ${shellQuote(row.cwd)} && ${env}claude --resume ${row.sessionId}${fork}`
  },

  displayCommand(row) {
    const cd = row.cwd ? `cd ${shellQuote(row.cwd)} && ` : ''
    return `${cd}claude --resume ${row.sessionId}`
  },

  version: claudeVersion,
}

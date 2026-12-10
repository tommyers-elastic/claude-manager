// opencode: live state from its background service (live.ts), reopened with
// `opencode -s <id>`. History comes from its database (reader.ts).
//
// opencode's terminal UI is a client of one shared background service (the
// default; `--standalone` opts out), and that service is the only process
// writing a session. So a second window on a live session is a second client,
// which opencode supports, not a second writer: `multiClient` lets the
// launcher resume it. Fork and focus aren't offered for opencode yet.

import type { SessionRow } from '../../../shared/types.ts'
import { SAFE_PATH, shellQuote } from '../../shell.ts'
import { OPENCODE_ID_RE } from '../ids.ts'
import type { Provider } from '../types.ts'
import { binary, OpencodePoller, opencodeVersion, type RootOf } from './live.ts'

let rootOf: RootOf = (id) => id
/** Child sessions show on their top-level session's row; the history reader knows the tree. */
export function setSessionTree(fn: RootOf) {
  rootOf = fn
}
const poller = new OpencodePoller({ bin: binary, rootOf: (id) => rootOf(id) })

/** Plain `opencode` when it's on PATH (or not found at all); the installer's path otherwise. */
function exe(): string {
  const b = binary()
  return !b || b.onPath || !SAFE_PATH.test(b.path) ? 'opencode' : shellQuote(b.path)
}

export function resumeCommand(row: Pick<SessionRow, 'cwd' | 'sessionId'>, bin = exe()): string | null {
  if (!OPENCODE_ID_RE.test(row.sessionId)) return null
  if (!row.cwd || !SAFE_PATH.test(row.cwd)) return null
  return `cd ${shellQuote(row.cwd)} && ${bin} -s ${row.sessionId}`
}

export const opencode: Provider = {
  id: 'opencode',
  name: 'opencode',
  actions: new Set(['resume']),
  multiClient: true,

  poll: () => poller.poll(),

  command: (row, action) => (action === 'resume' ? resumeCommand(row) : null),

  displayCommand(row) {
    const cd = row.cwd ? `cd ${shellQuote(row.cwd)} && ` : ''
    return `${cd}${exe()} -s ${row.sessionId}`
  },

  version: opencodeVersion,
}

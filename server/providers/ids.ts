// Session ids, per provider. Ids cross the API boundary and end up unquoted in
// commands typed into a terminal (see launcher.ts), so each shape is anchored
// and narrow: nothing that can carry a quote, space, slash, `$` or control
// character passes. The shapes are disjoint, so an id alone names its provider.

import type { ProviderId } from '../../shared/types.ts'

/** Claude Code: a lowercase UUID (transcript file name, `agents --json`). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** opencode: `ses_` + base62 (26 characters today; the bounds leave room). */
export const OPENCODE_ID_RE = /^ses_[A-Za-z0-9]{8,64}$/

/** The provider an id belongs to, or null when it is no valid session id at all. */
export function providerOf(id: unknown): ProviderId | null {
  if (typeof id !== 'string') return null
  if (UUID_RE.test(id)) return 'claude'
  if (OPENCODE_ID_RE.test(id)) return 'opencode'
  return null
}

export function isSessionId(id: unknown): id is string {
  return providerOf(id) !== null
}

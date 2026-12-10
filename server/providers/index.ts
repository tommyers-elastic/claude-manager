// The providers this build supports. Each registers here, in shared
// ProviderId, and with its id shape in ids.ts.

import type { ProviderId } from '../../shared/types.ts'
import { claude } from './claude.ts'
import { opencode } from './opencode/provider.ts'
import type { Provider } from './types.ts'

export { isSessionId, providerOf } from './ids.ts'
export type { Provider } from './types.ts'

const registry: Partial<Record<ProviderId, Provider>> = { claude, opencode }

/** Every registered provider, polled together. */
export const providers: Provider[] = Object.values(registry)

export function providerFor(id: ProviderId): Provider | null {
  return registry[id] ?? null
}

// The providers this build supports. A second one (opencode) registers here
// and in shared ProviderId; its ids are already recognised by ids.ts.

import type { ProviderId } from '../../shared/types.ts'
import { claude } from './claude.ts'
import type { Provider } from './types.ts'

export { isSessionId, providerOf } from './ids.ts'
export type { Provider } from './types.ts'

const registry: Partial<Record<ProviderId, Provider>> = { claude }

/** Every registered provider, polled together. */
export const providers: Provider[] = Object.values(registry)

export function providerFor(id: ProviderId): Provider | null {
  return registry[id] ?? null
}

import type { BgState, LaunchAction, LiveStatus, ProviderId, SessionRow } from '../../shared/types.ts'

/** One live session as a provider reports it. The kind/bg fields are Claude's (`agents --json`); others leave them null. */
export interface LiveEntry {
  sessionId: string
  provider: ProviderId
  pid: number | null
  cwd: string | null
  kind: 'interactive' | 'background' | null
  startedAt: string | null
  name: string | null
  status: LiveStatus | null
  waitingFor: string | null
  bgId: string | null
  bgState: BgState | null
}

/**
 * What differs per coding agent once its sessions are in the Store: live state,
 * and the commands that reopen a session. Finding sessions and reading their
 * history is not here; see Store.setSession for where a provider feeds rows in.
 */
export interface Provider {
  readonly id: ProviderId
  /** Product name, for messages ("<name> reports it as active"). */
  readonly name: string
  /** The launch actions this tool supports from here; the others are refused with a message. */
  readonly actions: ReadonlySet<LaunchAction>
  /**
   * Can a live session be opened in another window? True only when the tool's
   * windows are clients of one process that alone writes the session
   * (opencode's background service). False: two windows would be two writers
   * on one transcript (Claude), so a live session is never plainly resumed.
   */
  readonly multiClient: boolean
  /** Live sessions across the config roots, each tagged with this provider. Throws when the tool can't be asked. */
  poll(roots: string[]): Promise<LiveEntry[]>
  /**
   * The command typed into a new terminal for an action, or null when it can't
   * be built safely. The launcher has already checked the id is this
   * provider's; every path must still be SAFE_PATH-checked and shell-quoted.
   */
  command(row: SessionRow, action: LaunchAction, defaultRoot: string): string | null
  /** For the user to copy (drawer, launch fallback). The app never types this into a terminal. */
  displayCommand(row: Pick<SessionRow, 'cwd' | 'sessionId'>): string
  /** Installed version, or null when the tool isn't installed. */
  version(): Promise<string | null>
}

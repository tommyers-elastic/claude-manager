// Optional PR state through the GitHub CLI. If gh is missing, signed out or
// slow, the answer is null and the UI shows the plain link. Read-only: only
// `gh pr view`, only for PR URLs the indexed sessions linked.

import { execFile } from 'node:child_process'
import type { PrState, SessionRow } from '../shared/types.ts'

const PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/
const OPEN_TTL = 5 * 60_000
const FAIL_TTL = 10 * 60_000

export class PrStates {
  private rows: () => SessionRow[]
  private cache = new Map<string, { at: number; v: PrState | null }>()
  private pending = new Map<string, Promise<PrState | null>>()
  private unavailableUntil = 0

  constructor(rows: () => SessionRow[]) {
    this.rows = rows
  }

  private known(url: string): boolean {
    return this.rows().some((r) => r.prs.some((p) => p.url === url))
  }

  async state(url: string): Promise<PrState | null> {
    if (!PR_URL.test(url) || Date.now() < this.unavailableUntil || !this.known(url)) return null
    const hit = this.cache.get(url)
    if (hit) {
      const age = Date.now() - hit.at
      // Merged and closed PRs rarely change; open ones are rechecked.
      if (hit.v ? hit.v.state !== 'OPEN' || age < OPEN_TTL : age < FAIL_TTL) return hit.v
    }
    let p = this.pending.get(url)
    if (!p) {
      p = this.fetch(url).finally(() => this.pending.delete(url))
      this.pending.set(url, p)
    }
    return p
  }

  private fetch(url: string): Promise<PrState | null> {
    return new Promise((resolve) => {
      execFile(
        'gh',
        ['pr', 'view', url, '--json', 'state,isDraft,title'],
        { timeout: 8000, maxBuffer: 256 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' } },
        (err, stdout) => {
          let v: PrState | null = null
          if (err) {
            // No gh at all, or not signed in: stop asking for a while.
            const e = err as NodeJS.ErrnoException
            if (e.code === 'ENOENT' || /auth|login/i.test(String((err as { stderr?: string }).stderr ?? err.message)))
              this.unavailableUntil = Date.now() + FAIL_TTL
          } else {
            try {
              const j = JSON.parse(stdout) as Record<string, unknown>
              if (j.state === 'OPEN' || j.state === 'MERGED' || j.state === 'CLOSED')
                v = { url, state: j.state, isDraft: j.isDraft === true, title: typeof j.title === 'string' ? j.title.slice(0, 300) : '' }
            } catch {}
          }
          this.cache.set(url, { at: Date.now(), v })
          resolve(v)
        },
      )
    })
  }
}

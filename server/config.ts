// App-owned state lives in ~/.claude-manager (owner-only). Nothing here is ever
// written into Claude's own config directory, except the opt-in hooks installer.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AppConfig } from '../shared/types.ts'

export const APP_DIR = process.env.CLAUDE_MANAGER_DIR || path.join(os.homedir(), '.claude-manager')
export const CONFIG_PATH = path.join(APP_DIR, 'config.json')
export const DB_PATH = path.join(APP_DIR, 'index.db')
export const TOKEN_PATH = path.join(APP_DIR, 'token')

export const HOST = '127.0.0.1'
export const PORT = Number(process.env.CLAUDE_MANAGER_PORT || 4777)

/** Claude Code's config roots. CLAUDE_CONFIG_DIR moves it; several may be listed with ':'. */
export function claudeRoots(): string[] {
  const env = process.env.CLAUDE_CONFIG_DIR
  const roots = env ? env.split(path.delimiter).filter(Boolean) : [path.join(os.homedir(), '.claude')]
  return roots.map((r) => path.resolve(r))
}

/** opencode's data directory (holds opencode.db). OPENCODE_DATA_DIR overrides; read-only to us. */
export function opencodeDataDir(): string {
  if (process.env.OPENCODE_DATA_DIR) return path.resolve(process.env.OPENCODE_DATA_DIR)
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode')
}

/** opencode's cached model list (from models.dev), for context limits. */
export function opencodeModelsFile(): string {
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'opencode', 'models.json')
}

export const DEFAULT_CONFIG: AppConfig = {
  staleDays: 7,
  pollMs: 2500,
  terminal: 'iterm',
  contextWarnPct: 70,
  contextDangerPct: 85,
  notifyNeedsYou: true,
  notifyContext: false,
  notifySound: false,
  // Fallback only: rates are learned from Claude Code's own cost records when
  // a model has enough history (see server/pricing.ts). $ per million tokens.
  seedPrices: {
    'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
    'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
    'claude-fable-5': { input: 10, output: 50, cacheRead: 0.25 },
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
    'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
    'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
    'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5 },
    'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
    'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
    'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 },
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
    'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
  },
  searchToolOutput: false,
  excludeDirs: [],
}

export function ensureAppDir() {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 })
  // Tighten if it pre-existed with looser permissions.
  fs.chmodSync(APP_DIR, 0o700)
}

/** Write a file atomically with owner-only permissions. */
export function writePrivate(file: string, data: string) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, data, { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export function loadToken(): string {
  try {
    const t = fs.readFileSync(TOKEN_PATH, 'utf8').trim()
    if (/^[A-Za-z0-9_-]{32,}$/.test(t)) return t
  } catch {}
  const t = crypto.randomBytes(32).toString('base64url')
  writePrivate(TOKEN_PATH, t + '\n')
  return t
}

/** Terminal to open when the user hasn't chosen one: iTerm2 if it's installed, else Terminal.app. */
export function defaultTerminal(exists: (p: string) => boolean = fs.existsSync): AppConfig['terminal'] {
  const found = ['/Applications/iTerm.app', path.join(os.homedir(), 'Applications', 'iTerm.app')].some((p) => exists(p))
  return found ? 'iterm' : 'terminal'
}

export function loadConfig(): AppConfig {
  const base: AppConfig = { ...DEFAULT_CONFIG, terminal: defaultTerminal() }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    // A saved choice always wins; the default above only applies when there isn't one.
    return sanitizeConfig({ ...base, ...raw, seedPrices: { ...DEFAULT_CONFIG.seedPrices, ...(raw?.seedPrices ?? {}) } }, base)
  } catch {
    return structuredClone(base)
  }
}

export function saveConfig(c: AppConfig) {
  writePrivate(CONFIG_PATH, JSON.stringify(c, null, 2) + '\n')
}

const clamp = (v: unknown, lo: number, hi: number, d: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d

/** Validate a (possibly client-supplied) config. Unknown keys are dropped. */
export function sanitizeConfig(input: Partial<AppConfig> & Record<string, unknown>, base: AppConfig = DEFAULT_CONFIG): AppConfig {
  const c = { ...base, ...input }
  const prices: AppConfig['seedPrices'] = {}
  for (const [k, v] of Object.entries(c.seedPrices ?? {})) {
    if (!/^[\w.\-\[\]]{1,80}$/.test(k) || !v || typeof v !== 'object') continue
    prices[k] = { input: clamp(v.input, 0, 1e4, 0), output: clamp(v.output, 0, 1e4, 0), cacheRead: clamp(v.cacheRead, 0, 1e4, 0) }
  }
  return {
    staleDays: c.staleDays === null ? null : clamp(c.staleDays, 0.01, 3650, base.staleDays ?? 7),
    pollMs: clamp(c.pollMs, 1000, 60_000, base.pollMs),
    terminal: c.terminal === 'iterm' || c.terminal === 'terminal' || c.terminal === 'copy' ? c.terminal : base.terminal,
    contextWarnPct: clamp(c.contextWarnPct, 1, 100, base.contextWarnPct),
    contextDangerPct: clamp(c.contextDangerPct, 1, 100, base.contextDangerPct),
    notifyNeedsYou: typeof c.notifyNeedsYou === 'boolean' ? c.notifyNeedsYou : base.notifyNeedsYou,
    notifyContext: typeof c.notifyContext === 'boolean' ? c.notifyContext : base.notifyContext,
    notifySound: typeof c.notifySound === 'boolean' ? c.notifySound : base.notifySound,
    seedPrices: prices,
    searchToolOutput: typeof c.searchToolOutput === 'boolean' ? c.searchToolOutput : base.searchToolOutput,
    excludeDirs: Array.isArray(c.excludeDirs) ? c.excludeDirs.filter((d): d is string => typeof d === 'string' && d.length < 1024).slice(0, 100) : base.excludeDirs,
  }
}

/** Claude Code's transcript retention, from its user settings (default 30). */
export function readRetentionDays(root: string): number {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'))
    const v = s?.cleanupPeriodDays
    if (typeof v === 'number' && v >= 1) return v
  } catch {}
  return 30
}

// The auto-compact window Claude Code itself uses, read (never written) from
// its own files. Claude Code takes the window from, in order: a setting, then a
// server-supplied per-model table it caches in ~/.claude.json. Compaction fires
// at the window minus a fixed buffer for the summary and output.
//
// The cached table sits under an obfuscated feature-flag name that can change
// between versions, so it's found by its shape (an object whose `windows` maps
// model ids to token counts) rather than by name. No match means unknown.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Tokens held back from the window: 20k for output plus a 13k margin. */
export const COMPACT_BUFFER = 33_000
const MIN_WINDOW = 100_000
const MAX_WINDOW = 10_000_000

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const okWindow = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= MIN_WINDOW && v <= MAX_WINDOW

/** Find per-model window tables by shape in Claude Code's cached feature flags. */
export function findWindows(flags: unknown): Map<string, number> {
  const out = new Map<string, number>()
  if (!isObj(flags)) return out
  for (const v of Object.values(flags)) {
    const w = isObj(v) ? v.windows : null
    if (!isObj(w)) continue
    const entries = Object.entries(w).filter(([k]) => k !== 'default')
    // A real table: every entry is a model id with a plausible window.
    if (!entries.length || !entries.every(([k, n]) => /^claude-[\w.-]+$/.test(k) && okWindow(n))) continue
    for (const [k, n] of entries) if (!out.has(k)) out.set(k, n as number)
    if (okWindow(w.default) && !out.has('default')) out.set('default', w.default)
  }
  return out
}

/** A window the user set in settings.json (`autoCompactWindow`, top-level or per model). */
export function settingsWindow(settings: unknown, model: string): number | null {
  if (!isObj(settings)) return null
  const per = isObj(settings.modelSettings) && isObj(settings.modelSettings[model]) ? (settings.modelSettings[model] as Record<string, unknown>).autoCompactWindow : undefined
  for (const v of [per, settings.autoCompactWindow]) if (okWindow(v)) return v
  return null
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Claude Code keeps its global state next to the config dir, or in ~ for the default one. */
function globalFile(root: string): string {
  return root === path.join(os.homedir(), '.claude') ? path.join(os.homedir(), '.claude.json') : path.join(root, '.claude.json')
}

export interface Windows {
  /** Window for a model, or null when nothing says. */
  of(model: string): number | null
}

export function readWindows(root: string): Windows {
  const g = readJson(globalFile(root))
  const flagTable = findWindows(isObj(g) ? g.cachedGrowthBookFeatures : null)
  const settings = readJson(path.join(root, 'settings.json'))
  return {
    of(model) {
      return settingsWindow(settings, model) ?? flagTable.get(model) ?? null
    },
  }
}

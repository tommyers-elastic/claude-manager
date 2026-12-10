// Tests for the behaviour that is easy to get subtly wrong. Run: pnpm test

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { defaultTerminal } from './config.ts'
import { cleanEnv } from './launcher.ts'
import { applyEntry, emptyTokens, isHumanPrompt, newSessionAcc, splitLines } from './parse.ts'
import { fit, Pricing, sessionCost } from './pricing.ts'
import { parseQuery } from './search.ts'
import { findWindows, settingsWindow } from './window.ts'
import { hasOneMillion, limitKey, shellQuote, trendOf } from './store.ts'
import { redact } from './indexer.ts'
import { hasFullTextTerm, modelFamily, modelTitle, shortModel, splitModel } from '../client/src/format.ts'

const asst = (id: string, at: string, usage: Record<string, unknown>, content: unknown[] = [{ type: 'text', text: 'hi' }]) => ({
  type: 'assistant', timestamp: at, message: { id, model: 'claude-opus-5-5', usage, content },
})

test('usage is counted once per message id, even though each content block is its own entry', () => {
  const acc = newSessionAcc('s')
  const u = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 20 } }
  applyEntry(acc, asst('m1', '2026-01-01T00:00:00Z', u, [{ type: 'thinking' }]))
  applyEntry(acc, asst('m1', '2026-01-01T00:00:01Z', u, [{ type: 'text', text: 'x' }]))
  applyEntry(acc, asst('m1', '2026-01-01T00:00:02Z', u, [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]))
  const t = acc.tokensByModel['claude-opus-5-5']
  assert.equal(t.requests, 1)
  assert.equal(t.input, 10)
  assert.equal(t.cacheWrite1h, 20)
  assert.equal(t.cacheWrite5m, 0)
  assert.equal(acc.toolCalls, 1)
  // Context at last request = input + cache read + cache write.
  assert.equal(acc.lastContext, 130)
})

test('a trailing partial line is not consumed, so it is re-read once complete', () => {
  const buf = Buffer.from('{"a":1}\n{"b":2}\n{"c":')
  const { lines, consumed } = splitLines(buf)
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'])
  assert.equal(consumed, 16)
  assert.deepEqual(splitLines(Buffer.from('{"partial":')), { lines: [], consumed: 0 })
})

test('only things a person typed count as prompts', () => {
  const u = (content: unknown, extra = {}) => ({ type: 'user', message: { content }, ...extra })
  assert.equal(isHumanPrompt(u('fix the bug')), 'fix the bug')
  assert.equal(isHumanPrompt(u('<command-name>/model</command-name>')), null)
  assert.equal(isHumanPrompt(u('<task-notification>x')), null)
  assert.equal(isHumanPrompt(u('x', { isMeta: true })), null)
  assert.equal(isHumanPrompt(u('x', { origin: { kind: 'peer' } })), null)
  assert.equal(isHumanPrompt(u([{ type: 'tool_result', content: 'x' }])), null)
})

test('idle compactions are flagged so they never calibrate the context limit', () => {
  const acc = newSessionAcc('s')
  applyEntry(acc, { type: 'system', subtype: 'compact_boundary', timestamp: '2026-01-01T00:00:00Z', compactMetadata: { trigger: 'auto', preTokens: 250000, postTokens: 20000 } })
  applyEntry(acc, { type: 'system', subtype: 'informational', timestamp: '2026-01-01T00:00:01Z', content: 'Compacted while idle, before the prompt cache expired' })
  assert.equal(acc.compactions.length, 1)
  assert.equal(acc.compactions[0].idle, true)
  assert.equal(acc.lastContext, 20000)
})

// ---- pricing

const sample = (i: number, o: number, cr: number, w1: number, rates = [4, 20, 0.2]) => ({
  tokens: { ...emptyTokens(), input: i, output: o, cacheRead: cr, cacheWrite1h: w1 },
  costUSD: (rates[0] * (i + 2 * w1) + rates[1] * o + rates[2] * cr) / 1e6,
})

test('rates are recovered exactly from cost-state samples', () => {
  const r = fit([sample(630, 5306, 702150, 37675), sample(84, 12501, 2970461, 77151), sample(500, 1000, 100000, 5000), sample(100, 90000, 9000000, 300000)])
  assert.ok(r)
  assert.ok(Math.abs(r.input * 1e6 - 4) < 1e-6)
  assert.ok(Math.abs(r.output * 1e6 - 20) < 1e-6)
  assert.ok(Math.abs(r.cacheRead! * 1e6 - 0.2) < 1e-6)
})

test('an outlier (fast mode, long context) is dropped, but no consensus means no rate', () => {
  const good = [sample(630, 5306, 702150, 37675), sample(84, 12501, 2970461, 77151), sample(500, 1000, 100000, 5000), sample(100, 90000, 9000000, 300000), sample(10, 50000, 1000000, 1000)]
  const outlier = { ...sample(1000, 20000, 500000, 9000), costUSD: 99 }
  assert.ok(fit([...good, outlier]))
  // Four inconsistent samples must not "agree" on a made-up rate.
  const noise = [sample(1, 2, 3, 4, [1, 2, 3]), sample(5, 1, 9, 2, [9, 1, 1]), sample(7, 7, 1, 1, [2, 8, 4]), sample(3, 9, 9, 9, [5, 5, 0.1])]
  assert.equal(fit(noise), null)
})

test('session cost: reported total is used while current, then extended by later tokens', () => {
  const p = new Pricing()
  p.setSeeds({ m: { input: 1, output: 1, cacheRead: 1 } })
  const t = (n: number) => ({ ...emptyTokens(), input: n })
  const cs = { totalCostUSD: 5, requestsSeen: 3, mainTokensAt: { m: t(1_000_000) }, at: '2026-01-01T00:00:00Z' }
  assert.deepEqual(sessionCost(p, { costState: cs, requests: 3, mainByModel: { m: t(1_000_000) }, subagents: [] }), { usd: 5, source: 'reported' })
  const later = sessionCost(p, { costState: cs, requests: 4, mainByModel: { m: t(3_000_000) }, subagents: [] })
  assert.equal(later.source, 'estimated')
  assert.equal(later.usd, 7) // $5 reported + 2M tokens at $1/M
  // Subagents are already inside the reported total unless they started after it.
  const sub = { firstAt: '2025-12-31T00:00:00Z', byModel: { m: t(1_000_000) } }
  assert.equal(sessionCost(p, { costState: cs, requests: 3, mainByModel: { m: t(1_000_000) }, subagents: [sub] }).usd, 5)
  const lateSub = { firstAt: '2026-01-02T00:00:00Z', byModel: { m: t(1_000_000) } }
  assert.equal(sessionCost(p, { costState: cs, requests: 3, mainByModel: { m: t(1_000_000) }, subagents: [lateSub] }).usd, 6)
  const unknown = sessionCost(p, { costState: null, requests: 1, mainByModel: { other: t(10) }, subagents: [] })
  assert.equal(unknown.source, 'partial')
  assert.deepEqual(unknown.unpricedModels, ['other'])
})

// ---- quoting

test('shell quoting survives quotes and metacharacters', () => {
  assert.equal(shellQuote(`/tmp/it's $(rm -rf ~)`), `'/tmp/it'\\''s $(rm -rf ~)'`)
})

test('search input can never become FTS syntax', () => {
  const q = parseQuery('foo" OR bar NEAR(x dir:kibana "a b"')
  assert.equal(q.filters.dir, 'kibana')
  assert.ok(!/(^|\s)OR(\s|$)/.test(q.fts.replace(/"[^"]*"/g, '')))
})

// ---- hooks installer round trip (on a temp copy, never the real file)

test('hook install appends next to existing hooks and uninstall restores the original', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-hooks-'))
  process.env.CLAUDE_MANAGER_DIR = dir
  const h = await import('./hooks.ts')
  const root = path.join(dir, 'claude')
  fs.mkdirSync(root)
  const original = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: '/bin/true' }] }] } }
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify(original, null, 2) + '\n')
  const tok = 'T'.repeat(40)
  assert.equal(h.apply(root, 4777, tok, true).ok, true)
  const after = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'))
  assert.deepEqual(after.hooks.Stop[0], original.hooks.Stop[0])
  assert.equal(h.hooksInstalled(root, 4777, tok), true)
  assert.equal(h.hooksInstalled(root, 4777, 'X'.repeat(40)), false)
  assert.equal(h.apply(root, 4777, tok, false).ok, true)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8')), original)
  fs.rmSync(dir, { recursive: true, force: true })
})

// ---- indexer (on a temp tree)

test('the indexer reparses unchanged files after a parser version change, and appends incrementally', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-idx-'))
  const { Db } = await import('./db.ts')
  const { Indexer } = await import('./indexer.ts')
  const sid = '11111111-2222-4333-8444-555555555555'
  const proj = path.join(dir, 'projects', '-tmp-x')
  fs.mkdirSync(proj, { recursive: true })
  const file = path.join(proj, `${sid}.jsonl`)
  const line = (id: string) => JSON.stringify(asst(id, '2026-01-01T00:00:00Z', { input_tokens: 1, output_tokens: 1 })) + '\n'
  fs.writeFileSync(file, line('a') + line('a') + '{"type":"user","message":{"content":"half')
  const db = new Db(':memory:')
  const seen: any[] = []
  const ev = { session: (i: any) => seen.push(i.acc), subagent() {}, removed() {}, progress() {} }
  const ix = new Indexer(db, [dir], ev)
  await ix.start(); ix.stop()
  assert.equal(seen.at(-1).requests, 1)

  // Completing the partial line and appending must not double count.
  fs.appendFileSync(file, ' done"},"timestamp":"2026-01-01T00:00:01Z"}\n' + line('b'))
  const ix2 = new Indexer(db, [dir], ev)
  await ix2.start(); ix2.stop()
  assert.equal(seen.at(-1).requests, 2)
  assert.equal(seen.at(-1).humanPrompts, 1)

  // A file rewritten in place with different, longer content must be reparsed
  // from the start, not continued from the old offset (which would land mid-line).
  const lineAt = (id: string, at: string) => JSON.stringify(asst(id, at, { input_tokens: 1, output_tokens: 1 })) + '\n'
  fs.writeFileSync(file, lineAt('x', '2026-02-01T00:00:00Z') + lineAt('y', '2026-02-01T00:00:01Z') + lineAt('z', '2026-02-01T00:00:02Z') + lineAt('w', '2026-02-01T00:00:03Z'))
  const ix2b = new Indexer(db, [dir], ev)
  await ix2b.start(); ix2b.stop()
  assert.equal(seen.at(-1).requests, 4)
  assert.equal(seen.at(-1).humanPrompts, 0)
  // Restore the earlier content for the version test below.
  fs.writeFileSync(file, line('a') + '{"type":"user","message":{"content":"half done"},"timestamp":"2026-01-01T00:00:01Z"}\n' + line('b'))
  const ix2c = new Indexer(db, [dir], ev)
  await ix2c.start(); ix2c.stop()
  assert.equal(seen.at(-1).requests, 2)

  // Simulate state written by an older parser: it must be rebuilt, not trusted or skipped.
  db.db.exec(`UPDATE files SET state = json_set(state, '$.v', 1)`)
  seen.length = 0
  const ix3 = new Indexer(db, [dir], ev)
  await ix3.start(); ix3.stop()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].requests, 2)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('paths with control characters are refused for terminal commands', async () => {
  const { SAFE_PATH } = await import('./launcher.ts')
  assert.ok(SAFE_PATH.test("/Users/me/it's here"))
  assert.ok(!SAFE_PATH.test('/tmp/x\u0015rm -rf ~\u000f'))
  assert.ok(!SAFE_PATH.test('/tmp/a\tb'))
  assert.ok(!SAFE_PATH.test('relative/path'))
})

test('session ids are strict per provider: they reach terminal commands unquoted', async () => {
  const { isSessionId, providerOf } = await import('./providers/ids.ts')
  const { buildCommand } = await import('./launcher.ts')
  const uuid = '0f8b3c2a-1d4e-4f6a-9b7c-2e1d0a9f8b7c'
  const ses = 'ses_2b67e6e11ffeMGAKLpygqkKo5t'
  assert.equal(providerOf(uuid), 'claude')
  assert.equal(providerOf(ses), 'opencode')
  for (const bad of [
    uuid.toUpperCase(), `${uuid}\n`, ` ${uuid}`, `${uuid};rm -rf ~`, uuid.slice(0, 35), '-'.repeat(36),
    'ses_', 'ses_short', `${ses}'`, `${ses} x`, `${ses}\n`, `ses_${'a'.repeat(65)}`, 'ses_ab-cd_efgh', 'SES_abcdefgh', '../ses_abcdefgh',
    '', null, undefined, 42, { toString: () => uuid },
  ]) {
    assert.equal(providerOf(bad), null, JSON.stringify(String(bad)))
    assert.equal(isSessionId(bad), false)
  }
  // A row whose id doesn't belong to its own provider gets no command at all.
  const row = (sessionId: string, provider: 'claude' | 'opencode') => ({ sessionId, provider, cwd: '/tmp', configRoot: '/r' } as any)
  assert.equal(buildCommand(row(uuid, 'claude'), 'resume', '/r'), `cd '/tmp' && claude --resume ${uuid}`)
  assert.equal(buildCommand(row(ses, 'claude'), 'resume', '/r'), null)
  assert.equal(buildCommand(row(uuid, 'opencode'), 'resume', '/r'), null)
  // The opencode binary is plain `opencode` or its install path, depending on this machine's PATH.
  assert.match(buildCommand(row(ses, 'opencode'), 'resume', '/r') ?? '', new RegExp(`^cd '/tmp' && (opencode|'/[^']+/opencode') -s ${ses}$`))
  for (const a of ['fork', 'focus', 'attach'] as const) assert.equal(buildCommand(row(ses, 'opencode'), a, '/r'), null)
})

test('hook events need a real UUID session id', async () => {
  const { parseHookEvent } = await import('./hooks.ts')
  const ok = parseHookEvent({ session_id: '0f8b3c2a-1d4e-4f6a-9b7c-2e1d0a9f8b7c', hook_event_name: 'Stop' })
  assert.equal(ok?.event, 'Stop')
  for (const sid of ['-'.repeat(36), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa-', 'ses_2b67e6e11ffeMGAKLpygqkKo5t']) {
    assert.equal(parseHookEvent({ session_id: sid, hook_event_name: 'Stop' }), null, sid)
  }
})

test('a live entry in any config root blocks a plain resume, even after a stale one', async () => {
  const { liveReason } = await import('./launcher.ts')
  const id = '0f8b3c2a-1d4e-4f6a-9b7c-2e1d0a9f8b7c'
  const e = (pid: number | null, status: 'busy' | null) => ({
    sessionId: id, provider: 'claude' as const, pid, cwd: null, kind: null, startedAt: null, name: null, status,
    waitingFor: null, bgId: null, bgState: null,
  })
  const alive = (pid: number) => pid === 2
  assert.equal(liveReason([e(1, null), e(2, null)], id, 'Claude Code', alive), 'it is running (pid 2)')
  assert.equal(liveReason([e(1, null), e(null, 'busy')], id, 'Claude Code', alive), 'Claude Code reports it as active')
  assert.equal(liveReason([e(1, null)], id, 'Claude Code', alive), null)
  assert.equal(liveReason([e(2, null)], 'other', 'Claude Code', alive), null)
})

test('PR links that are not https are dropped (they become hrefs in the UI)', () => {
  const acc = newSessionAcc('s')
  applyEntry(acc, { type: 'pr-link', prNumber: 1, prUrl: 'javascript:alert(1)', prRepository: 'x/y' })
  assert.equal(acc.pr?.url ?? null, null)
  applyEntry(acc, { type: 'pr-link', prNumber: 2, prUrl: 'https://github.com/x/y/pull/2', prRepository: 'x/y' })
  assert.equal(acc.pr?.number, 2)
})

test('A session keeps every PR it linked, once each, with when it was last mentioned', () => {
  const acc = newSessionAcc('s')
  const link = (n: number, at: string) =>
    applyEntry(acc, { type: 'pr-link', prNumber: n, prUrl: `https://github.com/x/y/pull/${n}`, prRepository: 'x/y', timestamp: at })
  link(1, '2026-01-01T00:00:00Z')
  link(2, '2026-01-02T00:00:00Z')
  link(1, '2026-01-03T00:00:00Z')
  assert.deepEqual(acc.prs.map((p) => [p.number, p.firstAt, p.lastAt]), [
    [1, '2026-01-01T00:00:00Z', '2026-01-03T00:00:00Z'],
    [2, '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'],
  ])
  assert.equal(acc.pr?.number, 1)
})

test('redaction catches inline credentials without eating the surrounding command', () => {
  assert.equal(redact('curl -s -u elastic:changeme localhost:9200'), 'curl -s -u [redacted] localhost:9200')
  assert.equal(redact('git clone https://bob:hunter2@example.com/r.git'), 'git clone https://[redacted]@example.com/r.git')
  assert.equal(redact('A="-u elastic:changeme"; curl --user=a:b x'), 'A="-u [redacted]"; curl --user=[redacted] x')
  assert.equal(redact('curl -u $cred localhost:9200/_cat'), 'curl -u $cred localhost:9200/_cat')
})

test('worktrees: git output parses; repo root is the nearest .git', async () => {
  const { execFileSync } = await import('node:child_process')
  const { findRepoRoot } = await import('./store.ts')
  const { parseStatus, parseWorktreeList } = await import('./worktrees.ts')
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-wt-')))
  const main = path.join(dir, 'repo')
  const g = (...a: string[]) => execFileSync('git', a, { cwd: main, stdio: 'pipe' }).toString()
  fs.mkdirSync(path.join(main, 'src'), { recursive: true })
  g('init', '-q', '-b', 'main')
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x')
  g('worktree', 'add', '-q', '-b', 'feat', path.join(dir, 'repo-feat'))

  assert.equal(findRepoRoot(path.join(main, 'src')), main)
  const list = parseWorktreeList(g('worktree', 'list', '--porcelain'))
  assert.deepEqual(list.map((w) => [path.basename(w.path), w.branch]), [['repo', 'main'], ['repo-feat', 'feat']])

  const st = parseStatus('/x', '# branch.oid abc\n# branch.head feat\n# branch.upstream origin/feat\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b f.ts\n? new.txt\n? b.txt\n')
  assert.deepEqual(st, { path: '/x', changed: 1, untracked: 2, ahead: 2, behind: 1, upstream: 'origin/feat' })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('First-run terminal is iTerm2 when installed, otherwise Terminal.app', () => {
  assert.equal(defaultTerminal(() => true), 'iterm')
  assert.equal(defaultTerminal(() => false), 'terminal')
  assert.equal(defaultTerminal((p) => p.endsWith('/Applications/iTerm.app') && p.startsWith(os.homedir())), 'iterm')
})

test('Terminals we open do not inherit the starting Claude Code session\'s markers', () => {
  const env = cleanEnv({
    CLAUDE_CODE_CHILD_SESSION: '1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CODE_MESSAGING_TOKEN: 't',
    CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PID: '9', CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_USE_BEDROCK: '1', PATH: '/bin', HOME: '/h',
  })
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CONFIG_DIR', 'HOME', 'PATH'])
})

test('The list sparkline keeps compaction cliffs and ends on the latest value', () => {
  // 300 requests climbing to 380k, a compaction to 25k, then climbing again.
  const series: [string, number][] = []
  for (let i = 0; i < 150; i++) series.push(['t', 25_000 + i * 2_400])
  for (let i = 0; i < 150; i++) series.push(['t', 25_000 + i * 1_000])
  const t = trendOf(series)
  assert.ok(t.length <= 41)
  assert.equal(t[t.length - 1], series[299][1])
  assert.equal(Math.max(...t), 25_000 + 149 * 2_400)
  const peak = t.indexOf(Math.max(...t))
  assert.ok(t[peak + 1] < t[peak] / 2, 'the drop right after the peak is kept')
  assert.deepEqual(trendOf([['t', 5], ['t', 9]]), [5, 9])
})

test('1M variant is read from the cost record, never assumed', () => {
  const acc: any = { costState: { modelUsage: { 'claude-sonnet-5[1m]': {} } } }
  assert.equal(hasOneMillion(acc, 'claude-sonnet-5-5'), true)
  assert.equal(hasOneMillion(acc, 'claude-opus-5-5'), false)
  assert.equal(hasOneMillion({ costState: null } as any, 'claude-sonnet-5-5'), false)
  assert.equal(limitKey('claude-sonnet-5-5', true), 'claude-sonnet-5-5[1m]')
})

test('auto-compact windows are found by shape, not by flag name', () => {
  const flags = {
    some_renamed_flag: { windows: { 'claude-fable-5-2': 400000, 'claude-opus-5-5': 400000, default: 400000 }, hostPercent: 92 },
    unrelated: { windows: { desktop: 3, mobile: 4 } },
    other: { enabled: true },
    sizes: { windows: { 'claude-x': 12 } },
  }
  const w = findWindows(flags)
  assert.equal(w.get('claude-fable-5-2'), 400000)
  assert.equal(w.get('claude-x'), undefined)
  assert.equal(w.get('desktop'), undefined)
  assert.equal(findWindows(null).size, 0)
  assert.equal(settingsWindow({ autoCompactWindow: 250000 }, 'claude-a'), 250000)
  assert.equal(settingsWindow({ modelSettings: { 'claude-a': { autoCompactWindow: 300000 } }, autoCompactWindow: 250000 }, 'claude-a'), 300000)
  assert.equal(settingsWindow({ autoCompactWindow: 'auto' }, 'claude-a'), null)
})

test('model display: Claude ids whole, opencode ids split into provider and last segment', () => {
  const claude = (m: string) => [shortModel(m), modelFamily(m), modelTitle(m)]
  assert.deepEqual(claude('claude-opus-5-5'), ['Opus 5.5', 'opus', 'claude-opus-5-5'])
  assert.deepEqual(claude('claude-sonnet-4-5[1m]'), ['Sonnet 4.5 1M', 'sonnet', 'claude-sonnet-4-5[1m]'])
  assert.deepEqual(claude('claude-opus-4-5@20251101'), ['Opus 4.5', 'opus', 'claude-opus-4-5@20251101'])
  // A trailing date is not a minor version.
  assert.equal(shortModel('claude-sonnet-4-20250514'), 'Sonnet 4')
  assert.equal(shortModel('claude-haiku-4-5-20251001'), 'Haiku 4.5')
  // Bedrock and Vertex forms on a Claude row are shown whole, never split on '/'.
  assert.deepEqual(claude('us.anthropic.claude-opus-4-5-v1:0'), ['us.anthropic.claude-opus-4-5-v1:0', 'other', 'us.anthropic.claude-opus-4-5-v1:0'])
  const arn = 'arn:aws:bedrock:us-east-1:123:application-inference-profile/abc'
  assert.deepEqual(claude(arn), [arn, 'other', arn])
  const vertex = 'projects/p/locations/us-east5/publishers/anthropic/models/claude-opus-4-5'
  assert.deepEqual(splitModel(vertex, 'claude'), { provider: null, id: vertex })
  assert.equal(shortModel(vertex, 'claude'), vertex)
  assert.equal(shortModel('a/b/c'), 'a/b/c')
  assert.equal(shortModel(''), '—')
  assert.equal(shortModel(null), '—')

  const oc = (m: string) => [shortModel(m, 'opencode'), modelFamily(m, 'opencode'), modelTitle(m, 'opencode')]
  assert.deepEqual(oc('opencode/big-pickle'), ['big-pickle', 'other', 'opencode/big-pickle\nProvider: opencode'])
  assert.deepEqual(oc('openai/gpt-5.2-codex'), ['gpt-5.2-codex', 'other', 'openai/gpt-5.2-codex\nProvider: openai'])
  assert.deepEqual(oc('anthropic/claude-opus-4-5'), ['Opus 4.5', 'opus', 'anthropic/claude-opus-4-5\nProvider: anthropic'])
  assert.deepEqual(oc('openrouter/anthropic/claude-sonnet-4.5'), ['Sonnet 4.5', 'sonnet', 'openrouter/anthropic/claude-sonnet-4.5\nProvider: openrouter'])
  assert.deepEqual(splitModel('a/b/c', 'opencode'), { provider: 'a', id: 'c' })
  assert.deepEqual(splitModel('big-pickle', 'opencode'), { provider: null, id: 'big-pickle' })
  assert.equal(shortModel('', 'opencode'), '—')
})

test('hasFullTextTerm agrees with the server query parser', () => {
  for (const q of ['hello', 'dir:kibana', 'dir:kibana branch:main', 'dir:x hello', '"exact phrase"', '""', 'file:a.ts', 'foo:bar', 'model:opus role:user', '  '])
    assert.equal(hasFullTextTerm(q), parseQuery(q).fts !== '', q)
})

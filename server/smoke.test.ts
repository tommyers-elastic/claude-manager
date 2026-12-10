// Boots the real server against an empty temp config and checks the HTTP surface:
// auth, security headers, the built client and one API route. Needs `pnpm build` first.

import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

let child: ChildProcess
let base = ''
let token = ''
let dir = ''

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-smoke-'))
  fs.mkdirSync(path.join(dir, 'cfg', 'projects'), { recursive: true })
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/main.ts', '--no-open'], {
    env: { ...process.env, CLAUDE_MANAGER_DIR: path.join(dir, 'app'), CLAUDE_CONFIG_DIR: path.join(dir, 'cfg'), OPENCODE_DATA_DIR: path.join(dir, 'opencode'), CLAUDE_MANAGER_OPENCODE_BIN: '', CLAUDE_MANAGER_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  token = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 15_000)
    child.stdout!.on('data', (d) => {
      out += d
      const m = /\?t=([\w-]+)/.exec(out)
      if (m) { clearTimeout(timer); resolve(m[1]) }
    })
    child.stderr!.on('data', (d) => { out += d })
    child.on('exit', () => reject(new Error(`server exited early:\n${out}`)))
  })
})

after(() => {
  child?.kill()
  fs.rmSync(dir, { recursive: true, force: true })
})

const cookie = async () => {
  const r = await fetch(`${base}/?t=${token}`, { redirect: 'manual' })
  assert.equal(r.status, 302)
  return r.headers.get('set-cookie')!.split(';')[0]
}

test('requests without the token are refused', async () => {
  assert.equal((await fetch(`${base}/`)).status, 401)
  assert.equal((await fetch(`${base}/api/snapshot`)).status, 401)
  assert.equal((await fetch(`${base}/?t=wrong`)).status, 403)
})

test('a foreign Host header is refused (DNS rebinding)', async () => {
  // fetch() won't let a script set Host, so go through http directly.
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(base, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode!) })
    req.on('error', reject).end()
  })
  assert.equal(status, 421)
})

test('the built client is served with a strict CSP', async () => {
  const r = await fetch(`${base}/`, { headers: { cookie: await cookie() } })
  assert.equal(r.status, 200, 'client missing: run `pnpm build` first')
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'self'/)
  assert.match(await r.text(), /<div id="app"/)
})

test('the snapshot API answers for an empty install', async () => {
  const r = await fetch(`${base}/api/snapshot`, { headers: { cookie: await cookie() } })
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.ok(Array.isArray(body.sessions))
})

test('writes need JSON and a same-origin request', async () => {
  const c = await cookie()
  const r = await fetch(`${base}/api/config`, { method: 'POST', headers: { cookie: c, 'content-type': 'application/json' }, body: '{}' })
  assert.equal(r.status, 403)
})

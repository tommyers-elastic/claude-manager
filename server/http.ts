// HTTP API, SSE stream, static client and hook receiver.
//
// Threat model: any web page in the user's browser, and any local process.
// - Bound to 127.0.0.1 only; Host must be our own (blocks DNS rebinding).
// - The UI needs a random token, exchanged once from the printed URL for an
//   HttpOnly SameSite=Strict cookie.
// - State-changing requests also need a same-origin Origin header and a JSON
//   content type, so a foreign page can't forge them even with the cookie.
// - The hook endpoint has its own token (it lives in Claude's settings.json)
//   which grants nothing but posting events.

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppConfig, LaunchAction, SessionRow } from '../shared/types.ts'
import { exportFilename, exportMarkdown } from './export.ts'
import { isSessionId } from './providers/ids.ts'

const CLIENT_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../client/dist')
const COOKIE = 'cm_session'

export interface Handlers {
  boot: string
  snapshot(): unknown
  since(version: number): unknown[] | null
  subscribe(fn: (e: unknown) => void): () => void
  onClientsChanged(): void
  detail(id: string): Promise<unknown | null>
  setMeta(id: string, patch: Record<string, unknown>): unknown | null
  launch(id: string, action: LaunchAction): Promise<unknown | null>
  open(id: string, target: 'dir' | 'transcript'): Promise<unknown | null>
  search(q: string, limit: number): unknown
  setConfig(patch: Partial<AppConfig>): unknown
  hooksStatus(): unknown
  hooksApply(install: boolean): unknown
  hook(body: unknown): void
  pricing(): unknown
  usage(days: number): unknown
  worktrees(): Promise<unknown>
  worktreeStatus(path: string): Promise<unknown | null>
  prState(url: string): Promise<unknown | null>
  bulkMeta(body: Record<string, unknown>): unknown
  /** The session's row (for export), or null. */
  exportRow(id: string): SessionRow | null
}

export interface ServerOptions {
  host: string
  port: number
  token: string
  hookToken: string
  dev: boolean
}

const eq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2',
}

export function createServer(opts: ServerOptions, h: Handlers): http.Server {
  const allowedHosts = new Set([`127.0.0.1:${opts.port}`, `localhost:${opts.port}`])
  const allowedOrigins = new Set([`http://127.0.0.1:${opts.port}`, `http://localhost:${opts.port}`])
  if (opts.dev) { allowedHosts.add('localhost:5173'); allowedHosts.add('127.0.0.1:5173'); allowedOrigins.add('http://localhost:5173'); allowedOrigins.add('http://127.0.0.1:5173') }

  const send = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body)
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    })
    res.end(data)
  }

  const readBody = (req: http.IncomingMessage, limit: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
        chunks.push(c)
      })
      req.on('end', () => {
        if (!size) return resolve({})
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error('invalid JSON')) }
      })
      req.on('error', reject)
    })

  const authed = (req: http.IncomingMessage) => {
    const c = req.headers.cookie ?? ''
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(c)
    return !!m && eq(decodeURIComponent(m[1]), opts.token)
  }

  const sameOrigin = (req: http.IncomingMessage) => {
    const site = req.headers['sec-fetch-site']
    if (site && site !== 'same-origin' && site !== 'none') return false
    const origin = req.headers.origin
    return typeof origin === 'string' && allowedOrigins.has(origin)
  }

  const serveStatic = (req: http.IncomingMessage, res: http.ServerResponse, pathname: string) => {
    const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '')
    const file = path.resolve(CLIENT_DIST, rel)
    if (!file.startsWith(CLIENT_DIST + path.sep)) return send(res, 404, 'not found')
    let target = file
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      if (path.extname(rel)) return send(res, 404, 'not found')
      target = path.join(CLIENT_DIST, 'index.html') // client-side route
    }
    if (!fs.existsSync(target)) return send(res, 503, 'Client not built yet: run `pnpm build`.')
    const immutable = target.includes(`${path.sep}assets${path.sep}`)
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(target)] ?? 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    })
    fs.createReadStream(target).pipe(res)
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!allowedHosts.has(req.headers.host ?? '')) return send(res, 421, 'misdirected request')
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
      const p = url.pathname
      const method = req.method ?? 'GET'

      // ---- hook receiver: own token, observe only, reply immediately
      if (p.startsWith('/hook/')) {
        if (method !== 'POST' || !eq(p.slice('/hook/'.length), opts.hookToken)) return send(res, 404, 'not found')
        let body: unknown
        try { body = await readBody(req, 1024 * 1024) } catch { return send(res, 200, '') }
        send(res, 200, '') // empty 2xx: no effect on Claude
        setImmediate(() => { try { h.hook(body) } catch (e) { console.error('[hook]', e) } })
        return
      }

      // ---- token exchange: /?t=<token> sets the cookie and strips the token from the URL
      const t = url.searchParams.get('t')
      if (t !== null && method === 'GET') {
        if (!eq(t, opts.token)) return send(res, 403, 'Invalid token. Use the URL printed by `pnpm start`.')
        return send(res, 302, '', {
          'Set-Cookie': `${COOKIE}=${encodeURIComponent(opts.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
          Location: '/',
        })
      }

      if (!authed(req)) {
        if (p.startsWith('/api/')) return send(res, 401, { error: 'unauthorised' })
        return send(res, 401, 'Open the URL printed by `pnpm start` (it carries a one-time token).', { 'Content-Type': 'text/plain; charset=utf-8' })
      }

      if (!p.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') return send(res, 405, 'method not allowed')
        return serveStatic(req, res, p)
      }

      if (method !== 'GET') {
        if (!sameOrigin(req)) return send(res, 403, { error: 'cross-origin request refused' })
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'JSON only' })
      }

      // ---- API
      if (method === 'GET' && p === '/api/snapshot') return send(res, 200, h.snapshot())
      if (method === 'GET' && p === '/api/events') return sse(req, res, url)
      if (method === 'GET' && p === '/api/search') {
        const q = (url.searchParams.get('q') ?? '').slice(0, 500)
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50))
        return send(res, 200, h.search(q, limit))
      }
      if (method === 'GET' && p === '/api/pricing') return send(res, 200, h.pricing())
      if (method === 'GET' && p === '/api/usage') {
        const days = Math.min(120, Math.max(1, Math.floor(Number(url.searchParams.get('days'))) || 30))
        return send(res, 200, h.usage(days))
      }
      if (method === 'GET' && p === '/api/worktrees') return send(res, 200, await h.worktrees())
      if (method === 'GET' && p === '/api/worktrees/status') {
        const wp = url.searchParams.get('path') ?? ''
        const r = wp.length < 4096 ? await h.worktreeStatus(wp) : null
        return r ? send(res, 200, r) : send(res, 404, { error: 'unknown worktree' })
      }
      if (method === 'GET' && p === '/api/pr-state') {
        const u = url.searchParams.get('url') ?? ''
        const r = u.length < 300 ? await h.prState(u) : null
        // 204 when gh is unavailable or the PR is unknown: the UI just shows the link.
        if (!r) { res.writeHead(204); return res.end() }
        return send(res, 200, r)
      }
      if (method === 'POST' && p === '/api/sessions/meta') {
        const r = h.bulkMeta((await readBody(req, 256 * 1024)) as Record<string, unknown>)
        return r ? send(res, 200, r) : send(res, 400, { error: 'bad request' })
      }
      // Ids are matched loosely here and then checked strictly against every provider's shape.
      const ex = /^\/api\/session\/([\w-]{1,80})\/export\.md$/.exec(p)
      if (ex && method === 'GET' && isSessionId(ex[1])) {
        const row = h.exportRow(ex[1])
        if (!row) return send(res, 404, { error: 'unknown session' })
        if (row.provider !== 'claude') return send(res, 404, { error: 'export is not available for this kind of session yet' })
        if (!fs.existsSync(row.transcriptPath)) return send(res, 404, { error: 'transcript no longer exists' })
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${exportFilename(row)}"`,
          'Cache-Control': 'no-store',
        })
        try {
          for await (const chunk of exportMarkdown(row)) {
            if (res.destroyed) break
            if (!res.write(chunk)) await new Promise((r) => { res.once('drain', r); res.once('close', r) })
          }
        } catch (e) {
          console.error('[export]', e)
        }
        return res.end()
      }
      if (method === 'PUT' && p === '/api/config') return send(res, 200, h.setConfig((await readBody(req, 64 * 1024)) as Partial<AppConfig>))
      if (method === 'GET' && p === '/api/hooks') return send(res, 200, h.hooksStatus())
      if (method === 'POST' && (p === '/api/hooks/install' || p === '/api/hooks/uninstall')) return send(res, 200, h.hooksApply(p.endsWith('/install')))

      const m = /^\/api\/session\/([\w-]{1,80})(?:\/(meta|launch|open))?$/.exec(p)
      if (m && isSessionId(m[1])) {
        const [, id, action] = m
        if (!action && method === 'GET') {
          const d = await h.detail(id)
          return d ? send(res, 200, d) : send(res, 404, { error: 'unknown session' })
        }
        const body = (await readBody(req, 64 * 1024)) as Record<string, unknown>
        if (action === 'meta' && method === 'POST') {
          const r = h.setMeta(id, body)
          return r ? send(res, 200, r) : send(res, 404, { error: 'unknown session' })
        }
        if (action === 'launch' && method === 'POST') {
          const a = body.action
          if (a !== 'resume' && a !== 'fork' && a !== 'attach' && a !== 'focus') return send(res, 400, { error: 'bad action' })
          const r = await h.launch(id, a)
          return r ? send(res, 200, r) : send(res, 404, { error: 'unknown session' })
        }
        if (action === 'open' && method === 'POST') {
          const tg = body.target
          if (tg !== 'dir' && tg !== 'transcript') return send(res, 400, { error: 'bad target' })
          const r = await h.open(id, tg)
          return r ? send(res, 200, r) : send(res, 404, { error: 'unknown session' })
        }
      }
      return send(res, 404, { error: 'not found' })
    } catch (e: any) {
      console.error('[http]', e)
      if (!res.headersSent) send(res, 500, { error: String(e?.message ?? 'internal error').slice(0, 200) })
      else res.end()
    }
  })

  function sse(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    // Send headers now: a client that is already up to date gets no replay, and
    // EventSource only reports "open" once the response starts.
    res.write(': connected\n\n')
    const write = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`)
    const sinceParam = url.searchParams.get('since') ?? req.headers['last-event-id']
    const since = sinceParam != null && /^\d+$/.test(String(sinceParam)) ? Number(sinceParam) : null
    // Versions from a previous server process mean nothing here: send a snapshot.
    const sameBoot = url.searchParams.get('boot') === h.boot
    const replay = since !== null && sameBoot ? h.since(since) : null
    if (replay) for (const e of replay) write(e)
    else write({ type: 'snapshot', snapshot: h.snapshot() })
    const unsub = h.subscribe(write)
    const beat = setInterval(() => res.write(': ping\n\n'), 20_000)
    h.onClientsChanged()
    req.on('close', () => {
      clearInterval(beat)
      unsub()
      h.onClientsChanged()
    })
  }

  return server
}

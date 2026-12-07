/** Test helpers: a scratch data directory, a stand-in service on a Unix socket, a real service as a plain process. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export function scratch(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix))
  process.env.AIRLOCK_RUN = join(base, 'run')
  process.env.AIRLOCK_DATA = base
  return base
}

export function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** Serve a handler on a socket path; the body arrives parsed (or null). */
export function standIn(path: string, handler: (req: http.IncomingMessage, res: http.ServerResponse, body: any) => void | Promise<void>): Promise<http.Server> {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  const s = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => { let body = null; try { body = b ? JSON.parse(b) : null } catch { /* not json */ } void handler(req, res, body) })
  })
  return new Promise((r) => s.listen(path, () => r(s)))
}

/** Start a real service (by entry file) as a plain process and wait for its socket. */
export async function realService(root: string, entry: string, sock: string, env: Record<string, string> = {}): Promise<ChildProcess> {
  const p = spawn(process.execPath, [join(root, entry)], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', process.env.AIRLOCK_TEST_LOGS ? 'inherit' : 'ignore'] })
  for (let i = 0; i < 400 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 25))
  if (!existsSync(sock)) throw new Error(`${entry} never listened on ${sock}`)
  return p
}

export function install(root: string) {
  const r = spawnSync(process.execPath, [join(root, 'services/src/install.ts')], { env: process.env })
  if (r.status !== 0) throw new Error(`install: ${r.stderr}`)
}

export const until = async (f: () => boolean, ms = 5000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) return false; await new Promise((r) => setTimeout(r, 20)) } return true }

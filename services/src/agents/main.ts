/**
 * agents: the scripted agents. It has no socket of its own and reaches exactly one thing, the
 * gateway's agent socket. It shows the gateway the dispatch key to be handed a room run, then plays
 * that run in a process of its own (play.ts), which is given that one job and nothing else: its
 * agents' keys, never the dispatch key or another visitor's job. It holds no secret, no grant and no
 * route; it proposes, and hears back only what the gateway tells it.
 */
import { fork } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DISPATCH_KEY, RUN } from '../lib/paths.ts'
import { call, ServiceDown, sleep } from '../lib/sock.ts'
import type { Job } from './play.ts'

const PLAY = join(import.meta.dirname, 'play.ts')

function dispatchKey(): string {
  const k = process.env.AIRLOCK_DISPATCH_KEY ?? (() => { try { return readFileSync(DISPATCH_KEY, 'utf8').trim() } catch { return '' } })()
  delete process.env.AIRLOCK_DISPATCH_KEY
  return k
}

function run(job: Job) {
  // a clean environment: the child learns where the gateway is, and nothing else
  const child = fork(PLAY, [], { env: { AIRLOCK_RUN: RUN }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  child.send(job)
  child.on('exit', (code) => {
    if (code === 0) return
    void call('gateway', 'POST', '/agent/done', { run: job.run, ok: false, error: `the agent process exited ${code}` }, { headers: { 'x-airlock-agent-key': job.keys[0] } }).catch(() => {})
  })
}

async function loop() {
  const key = dispatchKey()
  if (!key) { console.error('[agents] no dispatch key; run npm run install'); process.exit(1) }
  console.log('[agents] waiting for room runs on the gateway')
  for (;;) {
    try {
      const r = await call<Job>('gateway', 'GET', '/agent/next', undefined, { timeoutMs: 30000, headers: { 'x-airlock-dispatch': key } })
      if (r.status === 200 && r.body) run(r.body)
      else if (r.status === 401) { console.error('[agents] the gateway refused the dispatch key'); await sleep(2000) }
    } catch (e) {
      if (!(e instanceof ServiceDown)) console.error('[agents]', (e as Error).message)
      await sleep(500)
    }
  }
}

process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
if (import.meta.main) await loop()

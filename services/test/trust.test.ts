/**
 * Sol review 1, finding 6: trust checks a grant, then awaits the registry. A revocation or the expiry
 * that lands during that wait must still refuse the grant, and two overlapping checks of one grant
 * must not both succeed. Real trust and ledger, a stand-in registry that can be held.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import type { ChildProcess } from 'node:child_process'
import type http from 'node:http'
import { install, json, realService, scratch, standIn, until } from './stand-in.ts'

const base = scratch('airlock-tr-')
const paths = await import('../src/lib/paths.ts')
const { call } = await import('../src/lib/sock.ts')

let hold: Promise<void> | null = null
let waiting = 0
const procs: ChildProcess[] = []
let registry: http.Server
before(async () => {
  install(paths.ROOT)
  registry = await standIn(paths.sockOf('registry'), async (req, res) => {
    if (hold) { waiting++; await hold; waiting-- }
    json(res, 200, { id: req.url!.split('/').pop(), owner: 'visitor:test', status: 'active' })
  })
  procs.push(await realService(paths.ROOT, 'services/src/ledger/main.ts', paths.sockOf('ledger')))
  procs.push(await realService(paths.ROOT, 'services/src/trust/main.ts', paths.sockOf('trust'), { AIRLOCK_GRANT_TTL: '2' }))
})
after(() => { for (const p of procs) p.kill('SIGKILL'); registry?.close(); rmSync(base, { recursive: true, force: true }) })

let n = 0
async function grant() {
  const r = await call('trust', 'POST', '/grants', { agent: 'ag_t', owner: 'visitor:test', session: 'se_t', room: 'test', cmd_sha256: 'a'.repeat(63) + String(n++ % 10), target: 'repo:toy-api' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.id as string
}
/** Hold the registry, run f while trust waits on it, then let it go. */
async function whileHeld<T>(check: () => Promise<T>, during: () => Promise<void>): Promise<T> {
  let release!: () => void
  hold = new Promise((r) => { release = r })
  const pending = check()
  await new Promise((r) => setTimeout(r, 150))
  await during()
  release()
  hold = null
  return pending
}

test('finding 6: a grant revoked while trust waits on the registry is refused', async () => {
  const id = await grant()
  const r = await whileHeld(() => call('trust', 'POST', '/check', { grant: id, agent: 'ag_t' }), async () => {
    const v = await call('trust', 'POST', '/revoke', { grant: id, reason: 'test' })
    assert.equal(v.body.revoked, 1, 'the grant being checked is still revocable')
  })
  assert.equal(r.body.ok, false)
  assert.equal(r.body.code, 'grant-revoked')
})

test('finding 6: a grant that expires while trust waits on the registry is refused', async () => {
  // grant times are whole seconds: exp = floor(issue) + 2, so only 3 s after issue is now past exp for certain
  const id = await grant()
  const r = await whileHeld(() => call('trust', 'POST', '/check', { grant: id, agent: 'ag_t' }, { timeoutMs: 10000 }), () => new Promise((res) => setTimeout(res, 3100)))
  assert.equal(r.body.ok, false)
  assert.equal(r.body.code, 'grant-expired')
})

test('finding 6: two overlapping checks of one grant: exactly one succeeds', async () => {
  const id = await grant()
  let second!: Promise<any>
  const first = await whileHeld(() => call('trust', 'POST', '/check', { grant: id, agent: 'ag_t' }), async () => {
    second = call('trust', 'POST', '/check', { grant: id, agent: 'ag_t' })
    // both inside trust at once: the second has passed trust's own checks too, or been refused before the registry
    await until(() => waiting === 2, 500)
  })
  const s = await second
  assert.deepEqual([first.body.ok, s.body.ok].sort(), [false, true], JSON.stringify([first.body, s.body]))
  assert.equal([first.body, s.body].find((b) => !b.ok).code, 'grant-used')
})

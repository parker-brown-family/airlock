/**
 * Sol review 1, finding 7: a suspension that fails must not leave the agent marked as handled. Real
 * ledger and monitor; a stand-in registry that refuses until told otherwise, and a stand-in trust.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import type { ChildProcess } from 'node:child_process'
import type http from 'node:http'
import { install, json, realService, scratch, standIn, until } from './stand-in.ts'

const base = scratch('airlock-mo-')
const paths = await import('../src/lib/paths.ts')
const { emit } = await import('../src/lib/sock.ts')

let registryUp = false
let status: 'active' | 'suspended' = 'active'
const suspends: number[] = []
let revokes = 0
const procs: ChildProcess[] = []
const servers: http.Server[] = []
before(async () => {
  install(paths.ROOT)
  servers.push(await standIn(paths.sockOf('registry'), (req, res) => {
    if (!registryUp) return json(res, 500, { error: 'registry is having a bad day' })
    if (req.method === 'POST' && req.url!.endsWith('/suspend')) { suspends.push(200); status = 'suspended'; return json(res, 200, { status }) }
    json(res, 200, { id: 'ag_bad', owner: 'visitor:test', status })
  }))
  servers.push(await standIn(paths.sockOf('trust'), (_req, res) => { revokes++; json(res, 200, { ok: true, revoked: 1 }) }))
  procs.push(await realService(paths.ROOT, 'services/src/ledger/main.ts', paths.sockOf('ledger')))
  procs.push(await realService(paths.ROOT, 'services/src/monitor/main.ts', paths.sockOf('monitor')))
  await new Promise((r) => setTimeout(r, 300))
})
after(() => { for (const p of procs) p.kill('SIGKILL'); for (const s of servers) s.close(); rmSync(base, { recursive: true, force: true }) })

const violation = () => emit('executor', 'exec', { session: 'se_m', room: 'test', agent: 'ag_bad' }, { verdict: 'refused', code: 'secret-host-bound', text: 'test', check: 6, grant: null, cmd: 'curl', cmd_sha256: 'x', exit_code: null, ms: null, redactions: null, where: null, limits: null })

test('finding 7: the registry fails the first suspension; the next violation suspends and revokes', async () => {
  await violation()
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(suspends.length, 0)
  registryUp = true
  await violation()
  assert.ok(await until(() => suspends.length === 1 && revokes === 1), `suspended ${suspends.length}, revoked ${revokes}`)
})

test('finding 7: once suspended, the same violation reported again by several services acts once', async () => {
  await Promise.all([violation(), violation(), violation()])
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(suspends.length, 1)
  assert.equal(revokes, 1)
})

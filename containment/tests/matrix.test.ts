/**
 * Sol review 1, finding 1: the connectivity matrix. Every service container tries every socket on the
 * box, and what it can reach must be exactly what layout.md's `reaches` column says, plus its own.
 * The expected matrix is read from the contract itself, not restated here.
 */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const base = mkdtempSync(join(tmpdir(), 'airlock-m-'))
process.env.AIRLOCK_RUN = join(base, 'run')
process.env.AIRLOCK_DATA = base
const { startStack, ORDER } = await import('../../services/src/stack.ts')
const { serviceArgs } = await import('../launch.ts')
const paths = await import('../../services/src/lib/paths.ts')

/** Every socket a container might try: each service's, the visitor API, and egress's per-caller doors. */
const NAMES = ['ledger', 'registry', 'profiles', 'authz', 'trust', 'executor', 'monitor', 'gateway', 'visitor', 'targets'] as const
const SOCKETS: Record<string, string> = Object.fromEntries([
  ...NAMES.map((n) => [n, paths.sockOf(n)]),
  ['egress/authz', paths.egressSock('authz')],
  ['egress/executor', paths.egressSock('executor')],
])

/** The contract: for each service row, the names in its `reaches` cell, mapped to sockets. */
function contract(): Record<string, string[]> {
  const md = readFileSync(join(paths.ROOT, 'docs', 'contracts', 'layout.md'), 'utf8')
  const out: Record<string, string[]> = {}
  for (const line of md.split('\n')) {
    const m = /^\| `([a-z]+)` \|(.*)\|(.*)\|(.*)\|\s*$/.exec(line)
    if (!m || !(ORDER as readonly string[]).includes(m[1])) continue
    const [svc, reaches] = [m[1], m[4].toLowerCase()]
    const names = [...reaches.matchAll(/\b(ledger|registry|profiles|authz|trust|executor|monitor|gateway|targets|egress)\b/g)].map((x) => x[1])
    // reaching egress means reaching egress through this service's own door
    out[svc] = [...new Set(names.map((n) => (n === 'egress' ? `egress/${svc}` : n)))]
  }
  return out
}
/** What a service listens on itself. */
const OWN: Record<string, string[]> = { gateway: ['gateway', 'visitor'], egress: ['egress/authz', 'egress/executor'], agents: [] }

let stack: Awaited<ReturnType<typeof startStack>>
before(async () => { stack = await startStack({ run: paths.RUN, data: base, contained: true, quiet: true }) })
after(async () => { await stack?.stop(); rmSync(base, { recursive: true, force: true }) })

function probe(svc: string): Promise<Record<string, string>> {
  const script = `
    const net = await import('node:net')
    const sockets = ${JSON.stringify(SOCKETS)}
    const out = {}
    for (const [name, path] of Object.entries(sockets)) {
      out[name] = await new Promise((r) => { const s = net.connect(path); s.on('connect', () => { s.destroy(); r('reached') }); s.on('error', (e) => r(e.code)) })
    }
    console.log(JSON.stringify(out))`
  const args = serviceArgs(svc as any).slice(0, -3)
  return new Promise((resolve, reject) => execFile('bwrap', [...args, '--', process.execPath, '--input-type=module', '-e', script], { timeout: 20000 }, (e, out, err) => {
    try { resolve(JSON.parse(out)) } catch { reject(new Error(`${svc}: ${err || e?.message}`)) }
  }))
}

test('every container reaches exactly the sockets layout.md gives it, and no other', async (t) => {
  const want = contract()
  for (const svc of ORDER) assert.ok(want[svc], `layout.md has a row for ${svc}`)
  for (const s of Object.values(SOCKETS)) assert.ok(existsSync(s), `${s} is up for the test`)
  const wrong: string[] = []
  const matrix: string[] = []
  for (const svc of ORDER) {
    const got = await probe(svc)
    const allowed = new Set([...want[svc], ...(OWN[svc] ?? [svc])])
    const reached = Object.keys(got).filter((k) => got[k] === 'reached')
    matrix.push(`${svc.padEnd(9)} → ${reached.join(', ') || 'nothing'}`)
    for (const k of Object.keys(SOCKETS)) if ((got[k] === 'reached') !== allowed.has(k)) wrong.push(`${svc} ${got[k] === 'reached' ? 'reaches' : 'cannot reach'} ${k} (${got[k]})`)
  }
  assert.deepEqual(wrong, [], `\n${matrix.join('\n')}`)
  for (const row of matrix) t.diagnostic(row)
})

test('the visitor API is where web looks for it, at the top of the runtime directory', async () => {
  assert.ok(existsSync(join(paths.RUN, 'visitor.sock')))
})

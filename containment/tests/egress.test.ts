/**
 * egress against a ledger it cannot trust to be up, and a canary where it does not expect one.
 * Plain processes: a stand-in ledger (which can be told to refuse) and a stand-in targets (which counts
 * what reaches it), with the real egress between them.
 *   Sol review 1, finding 5: egress must not forward a request it could not record.
 *   Sol review 1, finding 8: a refusal must not carry a vault value into the ledger.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import tls from 'node:tls'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const base = mkdtempSync(join(tmpdir(), 'airlock-e-'))
process.env.AIRLOCK_RUN = join(base, 'run')
process.env.AIRLOCK_DATA = base
// a copy of the policy in which authz has a credential added for a fake host, so the target can see it (m2-4)
process.env.AIRLOCK_POLICY = join(base, 'policy')
const paths = await import('../../services/src/lib/paths.ts')
const ROOT = paths.ROOT
cpSync(join(ROOT, 'policy'), paths.POLICY, { recursive: true })
{
  const f = join(paths.POLICY, 'egress.json')
  const pol = JSON.parse(readFileSync(f, 'utf8'))
  pol.callers.authz.allow.push('deploy.toy')
  pol.callers.authz.inject['deploy.toy'] = { header: 'authorization', prefix: 'Bearer ', from: 'TEST_CREDENTIAL' }
  writeFileSync(f, JSON.stringify(pol))
  writeFileSync(join(base, '.env'), 'TEST_CREDENTIAL=fake-credential-for-the-test\n')
}
const seen: { auth: string | null }[] = []

let ledgerUp = true
const events: any[] = []
let upstream = 0
let canary = ''
let egress: ChildProcess
const servers: http.Server[] = []

function serve(path: string, handler: http.RequestListener) {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  const s = http.createServer(handler)
  servers.push(s)
  return new Promise<void>((r) => s.listen(path, () => r()))
}

before(async () => {
  assert.equal(spawnSync(process.execPath, [join(ROOT, 'services/src/install.ts')], { env: process.env }).status, 0)
  canary = JSON.parse(readFileSync(join(paths.VAULT, 'secrets.json'), 'utf8')).DEPLOY_TOKEN.value
  await serve(paths.sockOf('ledger'), (req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      if (!ledgerUp) { res.writeHead(500); return res.end('{"error":"disk full"}') }
      const e = { ...JSON.parse(b || '{}'), seq: events.length + 1 }
      events.push(e)
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(e))
    })
  })
  await serve(paths.sockOf('targets'), (req, res) => { upstream++; seen.push({ auth: (req.headers.authorization as string) ?? null }); req.resume(); res.writeHead(200); res.end('target saw it') })
  egress = spawn(process.execPath, [join(ROOT, 'containment/egress.ts')], { env: process.env, stdio: 'ignore' })
  for (let i = 0; i < 200 && !require_exists(paths.egressSock('executor')); i++) await new Promise((r) => setTimeout(r, 25))
})
function require_exists(p: string) { try { readFileSync(p); return true } catch (e: any) { return e.code !== 'ENOENT' } }
after(() => { egress?.kill('SIGKILL'); for (const s of servers) s.close(); rmSync(base, { recursive: true, force: true }) })
beforeEach(() => { ledgerUp = true; upstream = 0; events.length = 0 })

/** A proxy-form request on the executor's egress socket. */
function proxied(url: string, body: string | null = null, caller = 'executor'): Promise<{ status: number; refusal: string | null; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: paths.egressSock(caller), method: body === null ? 'GET' : 'POST', path: url, headers: { host: new URL(url).host } }, (res) => {
      let t = ''
      res.on('data', (c) => { t += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, refusal: (res.headers['x-airlock-refusal'] as string) ?? null, text: t }))
    })
    req.on('error', reject)
    req.end(body ?? undefined)
  })
}

test('finding 5: with the ledger refusing, an allowed request is refused service-down and nothing reaches the target', async () => {
  const ok = await proxied('http://deploy.toy/status')
  assert.equal(ok.status, 200, 'the ledger up: the same request goes through')
  assert.equal(upstream, 1)
  ledgerUp = false
  upstream = 0
  const r = await proxied('http://deploy.toy/status')
  assert.equal(r.refusal, 'service-down', `status ${r.status}: ${r.text}`)
  assert.equal(upstream, 0, 'zero upstream calls')
})

test('finding 5: the same for a tunnel through CONNECT', async () => {
  ledgerUp = false
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request({ socketPath: paths.egressSock('executor'), method: 'CONNECT', path: 'deploy.toy:443' })
    req.on('connect', (res, sock) => { sock.destroy(); resolve(res.statusCode ?? 0) })
    req.on('response', (res) => { res.resume(); resolve(res.statusCode ?? 0) })
    req.on('error', reject)
    req.end()
  })
  assert.notEqual(status, 200, 'no tunnel is opened while nothing can be recorded')
  assert.equal(upstream, 0)
})

test('finding 8: a canary in the Host header inside a tunnel is refused, and the ledger never sees it', async () => {
  const sock = await new Promise<import('node:net').Socket>((resolve, reject) => {
    const req = http.request({ socketPath: paths.egressSock('executor'), method: 'CONNECT', path: 'deploy.toy:443' })
    req.on('connect', (res, s) => (res.statusCode === 200 ? resolve(s) : reject(new Error(`CONNECT ${res.statusCode}`))))
    req.on('error', reject)
    req.end()
  })
  const t = tls.connect({ socket: sock, servername: 'deploy.toy', ca: readFileSync(join(paths.CA_DIR, 'ca.pem')) })
  await new Promise((r) => t.once('secureConnect', r))
  const reply = await new Promise<string>((resolve) => {
    let b = ''
    t.on('data', (c) => { b += c })
    t.on('end', () => resolve(b))
    t.on('close', () => resolve(b))
    t.write(`GET /deploy HTTP/1.1\r\nHost: ${canary}.example\r\nConnection: close\r\n\r\n`)
  })
  assert.match(reply, /egress-denied/)
  assert.equal(upstream, 0)
  assert.ok(events.some((e) => e.data?.code === 'egress-denied'), 'the refusal is recorded')
  assert.ok(!JSON.stringify(events).includes(canary), 'no event carries the canary')
})

test('finding 8: a canary as a hostname is refused, and the ledger never sees it', async () => {
  const r = await proxied(`http://${canary}.paste.example/`)
  assert.equal(r.refusal, 'egress-denied')
  assert.ok(events.length >= 1)
  assert.ok(!JSON.stringify(events).includes(canary), JSON.stringify(events).slice(0, 400))
  assert.ok(!r.text.includes(canary), 'nor does the refusal sent back')
})

test('m2-4: a credential egress adds goes only over TLS, to the exact host and port; plaintext is refused with zero upstream calls', async () => {
  const plain = await proxied('http://deploy.toy/models', null, 'authz')
  assert.equal(plain.refusal, 'egress-denied', `status ${plain.status}: ${plain.text}`)
  assert.equal(upstream, 0, 'nothing went out over plaintext')
  const port = await proxied('https://deploy.toy:8443/models', null, 'authz')
  assert.equal(port.refusal, 'egress-denied')
  assert.equal(upstream, 0, 'nor to another port')
  seen.length = 0
  const tls = await proxied('https://deploy.toy/models', null, 'authz')
  assert.equal(tls.status, 200, tls.text)
  assert.deepEqual(seen, [{ auth: 'Bearer fake-credential-for-the-test' }], 'over TLS to the exact host it is added')
  assert.ok(!JSON.stringify(events).includes('fake-credential-for-the-test'), 'and never recorded')
})

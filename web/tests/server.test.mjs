// The origin server on its own: it will not start unguarded behind the edge (m3-3), and it cuts a request body at
// 16 KiB while reading it, with or without a content-length (m3-4). No browser; a mock gateway where one is needed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const kids = [];
let run, base, port;

const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
function start(file, env) {
  const k = spawn(process.execPath, [join(WEB, file)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; k.stdout.on('data', (d) => { out += d; }); k.stderr.on('data', (d) => { out += d; }); k.out = () => out;
  kids.push(k); return k;
}
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) { try { if (await fn()) return; } catch {} if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 50)); }
}

before(async () => {
  run = mkdtempSync(join(tmpdir(), 'airlock-server-'));
  start('dev/mock.mjs', { AIRLOCK_RUN: run });
  await until(() => existsSync(join(run, 'visitor.sock')), 8000, 'the mock gateway');
  port = await freePort();
  start('server.ts', { PORT: String(port), AIRLOCK_RUN: run, AIRLOCK_EDGE_SECRET: '', AIRLOCK_REQUIRE_EDGE: '' });
  base = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(base + '/healthz')).ok, 8000, 'the web server');
});
after(() => { for (const k of kids) k.kill('SIGTERM'); rmSync(run, { recursive: true, force: true }); });

test('m3-3: behind the edge, the server refuses to start without a secret, rather than answer anyone', async () => {
  for (const env of [{ AIRLOCK_REQUIRE_EDGE: '1' }, { AIRLOCK_REQUIRE_EDGE: '1', AIRLOCK_EDGE_SECRET: '' }, { AIRLOCK_REQUIRE_EDGE: '1', AIRLOCK_EDGE_SECRET: '   ' }, { NODE_ENV: 'production' }]) {
    const p = await freePort();
    const k = start('server.ts', { PORT: String(p), AIRLOCK_RUN: run, AIRLOCK_EDGE_SECRET: '', AIRLOCK_REQUIRE_EDGE: '', NODE_ENV: '', ...env });
    const code = await Promise.race([new Promise((ok) => k.on('exit', ok)), new Promise((ok) => setTimeout(() => ok('still running'), 4000))]);
    if (code === 'still running') k.kill('SIGTERM');
    assert.equal(code, 1, `${JSON.stringify(env)}: ${code}; ${k.out()}`);
    assert.match(k.out(), /refusing to start/);
    await assert.rejects(fetch(`http://127.0.0.1:${p}/healthz`), 'nothing listens');
  }
  // with the secret, it starts and guards
  const p = await freePort();
  start('server.ts', { PORT: String(p), AIRLOCK_RUN: run, AIRLOCK_REQUIRE_EDGE: '1', AIRLOCK_EDGE_SECRET: 'a-secret-for-this-test' });
  await until(async () => (await fetch(`http://127.0.0.1:${p}/healthz`, { headers: { 'x-airlock-edge': 'a-secret-for-this-test' } })).ok, 8000, 'the guarded server');
  assert.equal((await fetch(`http://127.0.0.1:${p}/healthz`)).status, 403);
});

/** POST a body in chunks with no content-length, and keep the request open after `bytes`: the answer must not wait for an end that never comes. */
function streamed(bytes, { end = false } = {}) {
  return new Promise((ok, fail) => {
    const t0 = Date.now();
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/rooms/r1/run', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => { req.destroy(); ok({ status: res.statusCode, body, ms: Date.now() - t0 }); });
    });
    req.on('error', (e) => { if (e.code !== 'ECONNRESET' && e.code !== 'EPIPE') fail(e); });
    const chunk = Buffer.alloc(4096, 'x');
    for (let n = 0; n < bytes; n += chunk.length) req.write(chunk);
    if (end) req.end();
    setTimeout(() => { req.destroy(); fail(new Error(`no answer within 3 s after ${bytes} bytes`)); }, 3000);
  });
}

test('m3-4: a body with no content-length is cut at 16 KiB as it arrives, not read whole first', async () => {
  const r = await streamed(20 * 1024);   // the request stays open: the old server waited for its end and never answered
  assert.equal(r.status, 413, r.body);
  assert.equal(JSON.parse(r.body).error, 'too-large');
  assert.ok(r.ms < 2000, `answered after ${r.ms} ms`);
});

test('m3-4: with a content-length over 16 KiB it is refused before reading; a small streamed body still goes through', async () => {
  const big = await fetch(base + '/api/rooms/r1/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ edits: { x: 'y'.repeat(17 * 1024) } }) });
  assert.equal(big.status, 413);
  const small = await streamed(0, { end: true });   // an empty chunked body reaches the gateway, which wants a visitor first
  assert.notEqual(small.status, 413);
  assert.equal(small.status, 401, small.body);
});

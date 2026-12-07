// The origin server on its own: it will not start unguarded behind the edge (m3-3). No browser; a mock gateway.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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

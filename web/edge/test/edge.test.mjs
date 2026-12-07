// The edge, tested locally under `wrangler dev` in front of the real web server (web/server.ts) and the mock gateway.
// Nothing is deployed and nothing reaches Cloudflare: wrangler dev runs the Worker in a local workerd. Headless only.
//
// It proves: the origin refuses any request without the edge's secret (403) once AIRLOCK_EDGE_SECRET is set; a
// visitor cannot supply that header themselves; the event stream passes through live, not buffered; /api/* is rate
// limited per address; every response carries the strict headers; and with the origin down, the edge fails closed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const EDGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(EDGE, '..');
const SECRET = randomBytes(24).toString('hex');
const kids = [];
let dir, origin, edge, deadEdge;

const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
function start(cmd, args, env, cwd = WEB) {
  const k = spawn(cmd, args, { cwd, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = ''; k.stdout.on('data', (d) => { log += d; }); k.stderr.on('data', (d) => { log += d; }); k.log = () => log;
  kids.push(k); return k;
}
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) { try { if (await fn()) return; } catch {} if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 100)); }
}
async function wrangler(originUrl) {
  const port = await freePort();
  const k = start(join(EDGE, 'node_modules/.bin/wrangler'), ['dev', '--ip', '127.0.0.1', '--port', String(port), '--env-file', join(dir, 'edge.env'),
    '--var', `AIRLOCK_ORIGIN:${originUrl}`, '--show-interactive-dev-session=false', '--persist-to', join(dir, 'wrangler-state')], {}, EDGE);
  await until(() => /Ready on/.test(k.log()), 60000, 'wrangler dev');
  return `http://127.0.0.1:${port}`;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'airlock-edge-'));
  writeFileSync(join(dir, 'edge.env'), `AIRLOCK_EDGE_SECRET=${SECRET}\n`);
  start(process.execPath, [join(WEB, 'dev/mock.mjs')], { AIRLOCK_RUN: dir, MOCK_SPEED: '1', MOCK_GRANT_S: '3' });
  await until(() => existsSync(join(dir, 'visitor.sock')), 8000, 'the mock gateway');
  const port = await freePort();
  start(process.execPath, [join(WEB, 'server.ts')], { PORT: String(port), AIRLOCK_RUN: dir, AIRLOCK_EDGE_SECRET: SECRET });
  origin = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(origin + '/healthz', { headers: { 'x-airlock-edge': SECRET } })).ok, 8000, 'the origin');
  edge = await wrangler(origin);
  deadEdge = await wrangler(`http://127.0.0.1:${await freePort()}`);   // an origin nobody listens on
});
after(() => {
  for (const k of kids) { try { process.kill(-k.pid, 'SIGTERM'); } catch {} }
  rmSync(dir, { recursive: true, force: true });
});

test('the origin refuses every request without the edge secret, and serves one with it', async () => {
  for (const [path, init] of [['/', {}], ['/healthz', {}], ['/api/rooms', {}], ['/events', {}], ['/api/session', { method: 'POST', body: '{}' }]]) {
    assert.equal((await fetch(origin + path, init)).status, 403, `${path} with no header`);
    assert.equal((await fetch(origin + path, { ...init, headers: { 'x-airlock-edge': SECRET.slice(0, -1) + 'x' } })).status, 403, `${path} with a wrong header`);
  }
  const ok = await fetch(origin + '/', { headers: { 'x-airlock-edge': SECRET } });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('strict-transport-security') ?? '', /max-age=\d+/);
});

test('through the edge the site serves, a forged edge header changes nothing, and the strict headers go out', async () => {
  const forged = await fetch(edge + '/stage/', { headers: { 'x-airlock-edge': 'guessed' } });
  assert.equal(forged.status, 200);
  assert.equal(forged.headers.get('x-airlock-edge'), null, 'the secret never comes back out');
  assert.match(forged.headers.get('strict-transport-security'), /max-age=63072000/);
  const csp = forged.headers.get('content-security-policy');
  assert.match(csp, /frame-ancestors 'none'/); assert.match(csp, /script-src 'self'/); assert.doesNotMatch(csp, /unsafe-inline/);
  assert.equal(forged.headers.get('x-frame-options'), 'DENY');
  assert.equal((await fetch(edge + '/', { method: 'PUT' })).status, 405);
});

test('the event stream passes through the edge live, a record at a time', { timeout: 60000 }, async () => {
  const s = await fetch(edge + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', redirect: 'manual' });
  assert.equal(s.status, 200);
  const cookie = s.headers.get('set-cookie').split(';')[0];
  const stop = new AbortController();
  const stream = await fetch(edge + '/events?since=0', { headers: { cookie, accept: 'text/event-stream' }, signal: stop.signal });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const run = await fetch(edge + '/api/rooms/r1/run', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{"edits":{}}' });
  assert.equal(run.status, 200);
  const t0 = Date.now(), seen = [];
  const reader = stream.body.getReader(), dec = new TextDecoder();
  let buf = '';
  while (!seen.some((x) => x.finished)) {
    let r; try { r = await reader.read(); } catch { break; }
    const { value, done } = r; if (done) break;
    buf += dec.decode(value, { stream: true });
    for (const m of buf.matchAll(/^event: (\w+)\ndata: (.*)$/gm)) if (!seen.find((x) => x.raw === m[2])) {
      const ev = JSON.parse(m[2]);
      seen.push({ raw: m[2], kind: m[1], at: Date.now() - t0, finished: ev.kind === 'room' && ev.data.state === 'finished' });
    }
  }
  stop.abort();
  const first = seen[0], last = seen.at(-1);
  assert.ok(last?.finished, 'room 1 finished on the stream');
  // the mock paces room 1 over seconds; buffered, every record would land together at the end
  assert.ok(last.at - first.at > 1500, `records arrived ${first.at} ms and ${last.at} ms after the run: streamed, not buffered`);
  assert.ok(new Set(seen.map((x) => Math.round(x.at / 250))).size > 3, 'records arrived spread out, not in one lump');
  console.log(`# ${seen.length} records through the edge, first at ${first.at} ms, last at ${last.at} ms`);
});

test('/api/* is rate limited per address at the edge; the rest is not', async () => {
  const codes = [];
  for (let i = 0; i < 30; i++) codes.push((await fetch(edge + '/api/rooms', { headers: { 'cf-connecting-ip': '198.51.100.7' } })).status);
  assert.ok(codes.slice(0, 15).every((c) => c === 200), `the first calls pass: ${codes.join(' ')}`);
  assert.ok(codes.includes(429), `some are refused: ${codes.join(' ')}`);
  const r = await fetch(edge + '/api/rooms', { headers: { 'cf-connecting-ip': '198.51.100.7' } });
  if (r.status === 429) { assert.equal((await r.json()).code, 'rate-limited'); assert.ok(r.headers.get('retry-after')); }
  assert.equal((await fetch(edge + '/', { headers: { 'cf-connecting-ip': '198.51.100.7' } })).status, 200, 'pages are not counted');
});

test('with the origin down, the edge fails closed with service-down', async () => {
  const r = await fetch(deadEdge + '/api/rooms');
  assert.equal(r.status, 502);
  assert.equal((await r.json()).code, 'service-down');
});

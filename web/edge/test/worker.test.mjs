// The Worker's routing, as a unit: its fetch handler called directly with a spy in place of the network, so no
// wrangler and no Cloudflare. It proves the secret only ever goes to the configured origin (m3-3).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.ts';

const ORIGIN = 'https://origin.example';
const SECRET = 'synthetic-edge-secret';
let sent, realFetch;
const env = (over = {}) => ({ AIRLOCK_ORIGIN: ORIGIN, AIRLOCK_EDGE_SECRET: SECRET, API_LIMIT: { limit: async () => ({ success: true }) }, ...over });

beforeEach(() => {
  sent = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({ url: new URL(String(url)), headers: new Headers(init?.headers) }); return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }); };
});
afterEach(() => { globalThis.fetch = realFetch; });

test('m3-3: every request goes to the configured origin, whatever its path or host says', async () => {
  const paths = ['/', '/stage/', '/api/rooms?x=1', '//evil.example/steal', '//evil.example:8443/api/rooms', '/%2F%2Fevil.example/x', '/..//evil.example/x', '/\\\\evil.example/x'];
  for (const path of paths) {
    const r = await worker.fetch(new Request('https://airlock.brownfamilysports.com' + path, { headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' } }), env());
    assert.equal(r.status, 200, path);
  }
  assert.equal(sent.length, paths.length);
  for (const s of sent) {
    assert.equal(s.url.origin, ORIGIN, `sent to ${s.url.href}`);
    assert.equal(s.headers.get('x-airlock-edge'), SECRET);
  }
  assert.equal(sent[2].url.pathname + sent[2].url.search, '/api/rooms?x=1', 'path and query are kept');
});

test('m3-3: with AIRLOCK_ORIGIN missing or not an http(s) URL, the edge refuses with 503 and sends nothing', async () => {
  for (const AIRLOCK_ORIGIN of [undefined, '', 'not a url', 'file:///etc/passwd', 'javascript:alert(1)']) {
    const r = await worker.fetch(new Request('https://airlock.brownfamilysports.com/api/rooms'), env({ AIRLOCK_ORIGIN }));
    assert.equal(r.status, 503, String(AIRLOCK_ORIGIN));
    assert.equal((await r.json()).code, 'service-down');
  }
  const r = await worker.fetch(new Request('https://airlock.brownfamilysports.com/'), env({ AIRLOCK_EDGE_SECRET: '' }));
  assert.equal(r.status, 503, 'no secret');
  assert.equal(sent.length, 0);
});

test('a forwarding header a caller sends never sets the address the rate limit counts', async () => {
  const keys = [];
  const e = env({ API_LIMIT: { limit: async ({ key }) => { keys.push(key); return { success: true }; } } });
  await worker.fetch(new Request('https://airlock.brownfamilysports.com/api/rooms', { headers: { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.2', 'true-client-ip': '198.51.100.3' } }), e);
  // on Cloudflare, cf-connecting-ip is the edge's own and a client copy is replaced; the other headers are never read
  assert.deepEqual(keys, ['203.0.113.9']);
});

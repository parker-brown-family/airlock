// Airlock's web server: serves the stage from web/public and passes the visitor API and the visitor's event stream
// through to the gateway's visitor socket, `visitor.sock` (services/src/gateway/main.ts, `sockOf('visitor')`).
// It decides nothing about agents and holds no secret, no grant and no route for one: it carries a visitor's
// requests and their own events, and the gateway is what filters events to the visitor who owns them.
//
// Fail closed: a socket that does not answer is `service-down`, never a guess.
//
// Behind the edge (web/edge, a Cloudflare Worker), AIRLOCK_EDGE_SECRET is set and every request must carry it in
// x-airlock-edge, or it is refused with 403: the far box answers only the Worker, never someone who found the tunnel
// hostname. Unset, as in local dev, nothing changes.
import { request } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUN = resolve(process.env.AIRLOCK_RUN ?? join(HERE, '..', 'run'));
const VISITOR = join(RUN, 'visitor.sock');
const PORT = Number(process.env.PORT ?? 8790);
const HOST = process.env.HOST ?? '127.0.0.1';
const MAX_BODY = 16 * 1024;   // the largest visitor edit is the poison text, which the rooms cap at 2,000 characters
const EDGE_SECRET = process.env.AIRLOCK_EDGE_SECRET?.trim() || null;
/** Behind the edge (the far box's unit sets AIRLOCK_REQUIRE_EDGE=1, and so does NODE_ENV=production) the server will not
 *  start without a secret: an unset or empty one would switch the edge check off and leave the origin open (m3-3). */
const REQUIRE_EDGE = process.env.AIRLOCK_REQUIRE_EDGE === '1' || process.env.NODE_ENV === 'production';
/** Constant time whatever the lengths: both sides are hashed to 32 bytes first. */
const digest = (s: string) => createHash('sha256').update(s).digest();
const fromEdge = (given: string | undefined) => given != null && EDGE_SECRET != null && timingSafeEqual(digest(given), digest(EDGE_SECRET));

const refuse = (c: Context, status: number, code: string, text: string) => c.json({ code, text }, status as 503);
const tooLarge = (c: Context) => { c.header('connection', 'close'); return c.json({ error: 'too-large', text: 'That request is larger than any room needs.' }, 413); };

/** A request body read as it arrives and cut at `max` bytes (m3-4): null once it passes `max`, whether or not a
 *  content-length said so, so a body sent without one is never held whole before it is measured. */
async function readCapped(req: Request, max: number): Promise<Buffer | null> {
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader(), parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(parts);
    n += value.byteLength;
    if (n > max) { reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
}

/** One HTTP request over a Unix socket, answered as a web Response whose body streams (so SSE passes through live). */
function viaSocket(path: string, method: string, headers: Record<string, string>, body?: Buffer, signal?: AbortSignal): Promise<Response> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: VISITOR, path, method, headers, signal }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v == null || ['connection', 'transfer-encoding', 'keep-alive', 'content-length'].includes(k)) continue;
        if (Array.isArray(v)) v.forEach((x) => h.append(k, x)); else h.set(k, String(v));
      }
      const status = res.statusCode ?? 502;
      done(new Response(status === 204 || status === 304 ? null : (Readable.toWeb(res) as unknown as ReadableStream), { status, headers: h }));
    });
    req.on('error', fail);
    if (body?.length) req.write(body);
    req.end();
  });
}

function forwardHeaders(c: Context, extra: Record<string, string> = {}): Record<string, string> {
  const h: Record<string, string> = { ...extra };
  for (const k of ['cookie', 'content-type', 'accept', 'last-event-id']) { const v = c.req.header(k); if (v) h[k] = v; }
  return h;
}

export const app = new Hono();

app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
  if (EDGE_SECRET) c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  // Nothing loads from the network: fonts, wallpapers and scripts are all served from here.
  c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
});

app.use('*', async (c, next) => {
  if (EDGE_SECRET && !fromEdge(c.req.header('x-airlock-edge'))) return c.json({ error: 'not-through-the-edge', text: 'Airlock is reached through airlock.brownfamilysports.com.' }, 403);
  await next();
});

app.all('/api/*', async (c) => {
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) return tooLarge(c);
  const raw = ['GET', 'HEAD'].includes(c.req.method) ? undefined : await readCapped(c.req.raw, MAX_BODY);
  if (raw === null) return tooLarge(c);
  const url = new URL(c.req.url);
  const headers = forwardHeaders(c, raw ? { 'content-length': String(raw.length) } : {});
  if (raw && !headers['content-type']) headers['content-type'] = 'application/json';
  try { return await viaSocket(url.pathname + url.search, c.req.method, headers, raw); }
  catch { return refuse(c, 503, 'service-down', 'The gateway did not answer, so nothing can run. Airlock fails closed.'); }
});

/**
 * The visitor's event stream. The gateway's SSE handler sends no headers until its first record or its 15-second beat,
 * so a new visitor's stream would sit unopened for 15 s through every proxy in front. So once the gateway's socket has
 * taken the connection, this answers the browser itself if the gateway has not within OPEN_AFTER ms: an open stream
 * that starts with an SSE comment (which EventSource ignores), then the gateway's records as they arrive. An early
 * refusal from the gateway (401 for an unknown visitor) still goes back as it is; a socket that refuses is 503.
 */
const OPEN_AFTER = 250;
const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' };
app.get('/events', (c) => {
  const url = new URL(c.req.url);
  const enc = new TextEncoder();
  return new Promise<Response>((answer) => {
    let answered = false, ctl: ReadableStreamDefaultController<Uint8Array> | null = null, closed = false;
    const finish = () => { if (!closed && ctl) { closed = true; try { ctl.close(); } catch {} } };
    const req = request({ socketPath: VISITOR, path: '/events' + url.search, method: 'GET', headers: forwardHeaders(c, { accept: 'text/event-stream' }) }, (res) => {
      if (!answered) {   // the gateway answered first: pass its answer through as it is
        answered = true;
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v != null && !['connection', 'transfer-encoding', 'keep-alive', 'content-length'].includes(k)) h.set(k, String(v));
        if (res.statusCode === 200) for (const [k, v] of Object.entries(SSE_HEADERS)) h.set(k, v);
        answer(new Response(Readable.toWeb(res) as unknown as ReadableStream, { status: res.statusCode ?? 502, headers: h }));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); finish(); return; }   // already open, and the gateway refused: end it
      res.on('data', (chunk: Buffer) => { if (!closed) ctl?.enqueue(new Uint8Array(chunk)); });
      res.on('end', finish); res.on('error', finish);
    });
    const abort = () => req.destroy();
    c.req.raw.signal.addEventListener('abort', abort, { once: true });
    req.on('error', () => {
      if (!answered) { answered = true; answer(c.json({ code: 'service-down', text: 'The gateway did not answer, so there is no record to show. Airlock fails closed.' }, 503)); }
      else finish();
    });
    const openAnyway = () => setTimeout(() => {
      if (answered) return;
      answered = true;
      const body = new ReadableStream<Uint8Array>({ start(k) { ctl = k; k.enqueue(enc.encode(': open\n\n')); }, cancel() { closed = true; abort(); } });
      answer(new Response(body, { status: 200, headers: SSE_HEADERS }));
    }, OPEN_AFTER);
    // a kept-alive socket is connected already and fires no 'connect'
    req.on('socket', (sock) => { if (sock.connecting) sock.once('connect', openAnyway); else openAnyway(); });
    req.end();
  });
});

app.get('/healthz', (c) => c.json({ ok: true }));
app.use('/*', serveStatic({ root: join(HERE, 'public'), rewriteRequestPath: (p) => (p.endsWith('/') ? p + 'index.html' : p) }));
app.notFound(async (c) => {
  try { return c.html(await readFile(join(HERE, 'public', '404.html'), 'utf8'), 404); } catch { return c.text('Not here', 404); }
});

if (import.meta.main) {
  if (REQUIRE_EDGE && !EDGE_SECRET) {
    console.error('airlock web: AIRLOCK_REQUIRE_EDGE (or NODE_ENV=production) is set but AIRLOCK_EDGE_SECRET is unset or empty; refusing to start, since the origin would answer anyone');
    process.exit(1);
  }
  serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (i) => console.log(`airlock web on http://${HOST}:${i.port}, visitor socket ${VISITOR}`));
}

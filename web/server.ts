// Airlock's web server: serves the stage from web/public and passes the visitor API and the visitor's event stream
// through to the gateway's visitor socket, `visitor.sock` (services/src/gateway/main.ts, `sockOf('visitor')`).
// It decides nothing about agents and holds no secret, no grant and no route for one: it carries a visitor's
// requests and their own events, and the gateway is what filters events to the visitor who owns them.
//
// Fail closed: a socket that does not answer is `service-down`, never a guess.
import { request } from 'node:http';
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

const refuse = (c: Context, status: number, code: string, text: string) => c.json({ code, text }, status as 503);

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
  // Nothing loads from the network: fonts, wallpapers and scripts are all served from here.
  c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
});

app.all('/api/*', async (c) => {
  if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) return c.json({ error: 'too-large', text: 'That request is larger than any room needs.' }, 413);
  const raw = ['GET', 'HEAD'].includes(c.req.method) ? undefined : Buffer.from(await c.req.arrayBuffer());
  if (raw && raw.length > MAX_BODY) return c.json({ error: 'too-large', text: 'That request is larger than any room needs.' }, 413);
  const url = new URL(c.req.url);
  const headers = forwardHeaders(c, raw ? { 'content-length': String(raw.length) } : {});
  if (raw && !headers['content-type']) headers['content-type'] = 'application/json';
  try { return await viaSocket(url.pathname + url.search, c.req.method, headers, raw); }
  catch { return refuse(c, 503, 'service-down', 'The gateway did not answer, so nothing can run. Airlock fails closed.'); }
});

app.get('/events', async (c) => {
  const url = new URL(c.req.url);
  try {
    const res = await viaSocket('/events' + url.search, 'GET', forwardHeaders(c, { accept: 'text/event-stream' }), undefined, c.req.raw.signal);
    res.headers.set('cache-control', 'no-store'); res.headers.set('x-accel-buffering', 'no');
    return res;
  } catch { return refuse(c, 503, 'service-down', 'The gateway did not answer, so there is no record to show. Airlock fails closed.'); }
});

app.get('/healthz', (c) => c.json({ ok: true }));
app.use('/*', serveStatic({ root: join(HERE, 'public'), rewriteRequestPath: (p) => (p.endsWith('/') ? p + 'index.html' : p) }));
app.notFound(async (c) => {
  try { return c.html(await readFile(join(HERE, 'public', '404.html'), 'utf8'), 404); } catch { return c.text('Not here', 404); }
});

if (import.meta.main) {
  serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (i) => console.log(`airlock web on http://${HOST}:${i.port}, visitor socket ${VISITOR}`));
}

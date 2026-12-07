// Airlock's edge Worker. Every request to airlock.brownfamilysports.com is passed to the far box's tunnel hostname
// (AIRLOCK_ORIGIN) with one header added, x-airlock-edge, carrying a secret only this Worker and the origin know; the
// origin (web/server.ts) refuses anything without it. A visitor's own copy of that header is dropped first, so it can
// never be supplied from outside. Responses stream straight back, the event stream included, and leave with strict
// security headers whatever the origin sent. /api/* is rate limited per client address.
//
// Fail closed: with no secret, no origin, or no rate limiter configured, it refuses rather than passing traffic on.

interface RateLimit { limit(o: { key: string }): Promise<{ success: boolean }> }
interface Env { AIRLOCK_ORIGIN?: string; AIRLOCK_EDGE_SECRET?: string; API_LIMIT?: RateLimit }

const EDGE_HEADER = 'x-airlock-edge';
const MAX_BODY = 16 * 1024;   // the same cap as the origin's: the largest room edit is a 2,000-character poison
// Hop-by-hop headers are the connection's, not the request's (RFC 9110 §7.6.1).
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

const SECURITY: Record<string, string> = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

/** The origin as scheme, host and port only, or null if AIRLOCK_ORIGIN is missing or is not an http(s) URL. */
function originOf(v: string | undefined): string | null {
  if (!v) return null;
  try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null; } catch { return null; }
}

function refuse(status: number, code: string, text: string, extra: Record<string, string> = {}): Response {
  const h = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY, ...extra });
  return new Response(JSON.stringify({ code, text }), { status, headers: h });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const secret = env.AIRLOCK_EDGE_SECRET;
    const origin = originOf(env.AIRLOCK_ORIGIN);
    if (!secret || !origin) return refuse(503, 'service-down', 'The edge is not configured, so nothing is passed on.');
    if (!['GET', 'HEAD', 'POST'].includes(request.method)) return refuse(405, 'method-not-allowed', 'Airlock answers GET, HEAD and POST.', { allow: 'GET, HEAD, POST' });

    const url = new URL(request.url);
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
    if (url.pathname.startsWith('/api/')) {
      if (!env.API_LIMIT) return refuse(503, 'service-down', 'The edge has no rate limiter, so it passes no API calls on.');
      const { success } = await env.API_LIMIT.limit({ key: ip });
      if (!success) return refuse(429, 'rate-limited', 'Too many requests from your address; wait a few seconds.', { 'retry-after': '10' });
      if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) return refuse(413, 'too-large', 'That request is larger than any room needs.');
    }

    const headers = new Headers(request.headers);
    headers.delete(EDGE_HEADER);                       // a visitor's copy never reaches the origin
    for (const h of HOP) headers.delete(h);
    headers.set(EDGE_HEADER, secret);
    headers.set('x-forwarded-for', ip);
    headers.set('x-forwarded-proto', 'https');

    // The configured origin, with only this request's path and query set on it (m3-3). Resolving the path against the
    // origin instead would let a path of //other.host/… name another host, and the secret would go there with it.
    const target = new URL(origin);
    target.pathname = url.pathname;
    target.search = url.search;
    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: request.method,
        headers,
        body: request.method === 'POST' ? request.body : null,
        redirect: 'manual',
      });
    } catch {
      return refuse(502, 'service-down', 'The far box did not answer, so nothing can run. Airlock fails closed.');
    }

    // Stream the body through untouched (the event stream arrives as it is written); only the headers change.
    const out = new Headers(upstream.headers);
    for (const h of HOP) out.delete(h);
    out.delete(EDGE_HEADER);
    for (const [k, v] of Object.entries(SECURITY)) out.set(k, v);
    if ((out.get('content-type') ?? '').startsWith('text/event-stream')) { out.set('cache-control', 'no-store'); out.set('x-accel-buffering', 'no'); }
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
  },
};

# web/edge — the Worker in front of Airlock

A Cloudflare Worker on `airlock.brownfamilysports.com`. It passes every request to the far box's tunnel hostname (`AIRLOCK_ORIGIN`, https://airlock-origin.phys-see-o.app), streams the answer back (the event stream included, unbuffered), and adds `x-airlock-edge: <secret>`. The origin (`web/server.ts`) refuses anything without that header with 403 whenever `AIRLOCK_EDGE_SECRET` is set in its environment. A visitor's own copy of the header is dropped before it is added, and it never comes back out.

The Worker also:

- sets strict headers on every answer: HSTS, a CSP with no inline script or style and `frame-ancestors 'none'`, `nosniff`, `no-referrer`, and a closed permissions policy;
- builds the outbound URL from the configured origin's scheme, host and port plus the request's path and query, never from anything the request says about hosts;
- limits `/api/*` only, to 20 requests per 10 seconds per client address (`cf-connecting-ip`, which Cloudflare sets), answering 429 `rate-limited`; pages and `/events` are not limited by the edge;
- answers GET, HEAD and POST only;
- fails closed: with no secret, no origin or no rate limiter it refuses with `service-down`, and an origin that does not answer is 502 `service-down`.

Approved as call-edge in `docs/plans/airlock/airlock.calls.json`.

## Test it locally

```sh
npm ci && npm test
```

`test/worker.test.mjs` calls the Worker's handler directly with a spy for the network. It proves every request goes to the configured origin and nowhere else, whatever its path or `Host` says (a path of `//other.host/…` included). It proves a missing or non-http(s) `AIRLOCK_ORIGIN` is refused, and that only `cf-connecting-ip` keys the rate limit. `test/edge.test.mjs` starts the mock gateway, `web/server.ts` with a random secret, and `wrangler dev` in front, all on 127.0.0.1. Nothing reaches Cloudflare. It proves that the origin refuses without the secret, that a forged header changes nothing, that the strict headers go out, that the event stream passes through a record at a time, that `/api/*` is rate limited, and that the edge fails closed with the origin down.

## Deploy

The far box's script does it (`deploy/farbox/airlock`, described in `deploy/farbox/README.md`). It makes the edge secret on the far box, keeps it in the web unit's environment file, and pipes it into the Worker without printing it:

```sh
ssh <far box> '~/airlock/deploy/farbox/airlock edge-secret' | (cd web/edge && npx -y wrangler@4 secret put AIRLOCK_EDGE_SECRET)
```

Then, from `web/edge`, logged in to wrangler on the account that holds the domain (`airlock.brownfamilysports.com` must have no DNS record of its own; the custom domain makes it):

```sh
npm ci && npx wrangler deploy
```

Until the secret is set the Worker refuses everything with 503, so either order is safe. Check both doors afterwards: the public address answers with a `strict-transport-security` header, and the origin hostname answers 403.

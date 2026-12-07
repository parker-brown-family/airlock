# web/edge — the Worker in front of Airlock

A Cloudflare Worker on `airlock.brownfamilysports.com`. It passes every request to the far box's tunnel hostname (`AIRLOCK_ORIGIN`, https://airlock-origin.phys-see-o.app), streams the answer back (the event stream included, unbuffered), and adds `x-airlock-edge: <secret>`. The origin (`web/server.ts`) refuses anything without that header with 403 whenever `AIRLOCK_EDGE_SECRET` is set in its environment. A visitor's own copy of the header is dropped before it is added, and it never comes back out.

The Worker also:

- sets strict headers on every answer: HSTS, a CSP with no inline script or style and `frame-ancestors 'none'`, `nosniff`, `no-referrer`, and a closed permissions policy;
- limits `/api/*` to 20 requests per 10 seconds per client address (Workers' rate-limit binding), answering 429 `rate-limited`; pages and `/events` are not counted;
- answers GET, HEAD and POST only;
- fails closed: with no secret, no origin or no rate limiter it refuses with `service-down`, and an origin that does not answer is 502 `service-down`.

Approved as call-edge in `docs/plans/airlock/airlock.calls.json`.

## Test it locally

```sh
npm ci && npm test
```

The test starts the mock gateway, `web/server.ts` with a random secret, and `wrangler dev` in front, all on 127.0.0.1. Nothing reaches Cloudflare. It proves that the origin refuses without the secret, that a forged header changes nothing, that the strict headers go out, that the event stream passes through a record at a time, that `/api/*` is rate limited, and that the edge fails closed with the origin down.

## Deploy

Run this from `web/edge`, logged in to wrangler on the account that holds the brownfamilysports.com zone. `airlock.brownfamilysports.com` must have no DNS record of its own; the custom domain creates it.

```sh
npm ci
npx wrangler whoami
npx wrangler deploy
```

Until the secret is set, the deployed Worker refuses everything with 503, so the order is safe. Make one secret and give it to both sides:

```sh
SECRET=$(openssl rand -hex 32)
printf %s "$SECRET" | npx wrangler secret put AIRLOCK_EDGE_SECRET
ssh omarchy-bfs "umask 077; mkdir -p ~/.config/airlock; printf 'AIRLOCK_EDGE_SECRET=%s\n' '$SECRET' > ~/.config/airlock/edge.env"
unset SECRET
```

On the far box, the web user unit reads that file (`EnvironmentFile=%h/.config/airlock/edge.env`) and is restarted. Then check both doors:

```sh
curl -sI https://airlock.brownfamilysports.com/ | grep -i strict-transport-security
curl -s -o /dev/null -w '%{http_code}\n' https://airlock-origin.phys-see-o.app/
```

The first prints the HSTS header; the second prints 403.

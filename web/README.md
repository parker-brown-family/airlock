# web/ — the stage

Airlock's visitor-facing site: a landing page, the stage (nine rooms, one at a time) and a "How it works" page. It is static HTML, CSS and JavaScript in `public/`, served by `server.ts` (Node 26, Hono) on 127.0.0.1:8790. The server passes `/api/*` and `/events` through to the gateway's visitor socket, `$AIRLOCK_RUN/visitor.sock`. It decides nothing and holds no grant or route. When the socket does not answer, it refuses with `service-down`.

Behind the edge (`edge/`), `AIRLOCK_EDGE_SECRET` is the one secret it holds: every request without it in `x-airlock-edge` is refused with 403. With `AIRLOCK_REQUIRE_EDGE=1` (the far box's unit sets it) or `NODE_ENV=production`, the server refuses to start if that secret is unset or empty. Request bodies are read as they arrive and cut at 16 KiB with 413, whether or not they carry a length.

## Run it

Against the real services (from the repository root, `npm run dev` puts the sockets in `run/`):

```sh
npm install && npm start
```

Against the mock gateway, which needs no services:

```sh
npm run dev
```

`npm run dev` starts `dev/mock.mjs` on `web/dev/run/visitor.sock` and the server pointed at it. The mock speaks the gateway's visitor API and replays `dev/recordings.json`, which is recorded from core's real services. `MOCK_SPEED` divides its pauses; `MOCK_GRANT_S` sets the grant lifetime (default 30).

When core changes a room, record it again with the real stack running:

```sh
AIRLOCK_RUN=../run node dev/record.mjs r6
```

With no room named, it records every room the gateway lists. A room that asks a person is recorded approving and denying, and room 6, which holds a grant on the wire, also unanswered, since its approval lapses when the hold lets go. Room 9 is recorded with the plug cut and restored; the room's own cut and restore records are kept, and the switch the visitor sets before a run is left to the mock. Every id becomes a placeholder the mock fills in afresh.

## Edit it

Pages are `pages/<name>.body.html`, wrapped by `pages/build.mjs` in the shared head and header. After editing a body:

```sh
node pages/build.mjs
```

A test fails when `public/` is stale.

## Test it

```sh
npm test
```

Headless Chromium only, no window. The tests check that every room runs to the end against the mock, including a room that finishes before its run request answers. They check that nothing scrolls sideways at 390 and 1280 px in light and dark, that colour contrast meets WCAG AA (axe-core), that the keys work, that `public/` is up to date, and that the server fails closed with no gateway.

`node tests/run-room.mjs r3 1280 dark 60000 out.jpg` runs one room in a browser and prints its verdict; set `BASE` to aim it at another server. `web/shots/` holds screenshots from the last such runs, every room against core's real services.

## What the stage assumes

- It reads event kinds, `by`, enum fields and refusal codes only; English from a service is shown, never matched.
- Room events carry no pass flag, so the stage judges a room from the codes `rooms/README.md` says it must show (`public/rooms.js`, `EXPECT`).
- Room 8's leak is an `egress` event with caller `plain`, verdict `allowed`, routed `paste`.
- A room the gateway does not list in `GET /api/rooms` is shown as not offered, and its Run button stays off.
- Rooms 4 and 6 end one of two ways, approved or denied; `EXPECT` lists both endings. Room 6 unanswered ends `approval-denied` too, when the held grant is let go, and the approval card counts down to the pending record's `expires_at`: in room 6 the moment the hold lets go, in room 4 the gateway's two-minute wait. A record without one falls back to the held grant's `exp`, less a second, and otherwise the card says it has no deadline. The mock works `expires_at` out again on each run (`$due`); it lets room 6's approval lapse, but never room 4's.
- A visitor edit the gateway refuses (`400`, `edit <name>: <why>`) is shown under its box in the gateway's words, and the room does not run; in room 6 that is an address `curl` could not take as one plain argument.
- The event stream is read with `fetch`, not `EventSource`, so a refusal is seen. Each connection sends the last record it holds as `?since` and `Last-Event-ID`, so a reconnect after the gateway's 30-minute lifetime replays nothing. A `429` (four streams per visitor), a gateway that is down, or a stream that ends within two seconds is waited out, from 2 s doubling to a minute, with one line in the room's head.
- A grant refused after check 4 is spent, because the executor reserves its one-time number at check 4.

The look is ported from Halo's site, another of our projects (its repository is private). Fonts are OFL (`public/fonts/`). The wallpapers are three Deep Quiet paintings under MIT (`public/walls/LICENSE`, `CREDITS.md`).

# web/ — the stage

Airlock's visitor-facing site: a landing page, the stage (nine rooms, one at a time) and a "How it works" page. It is static HTML, CSS and JavaScript in `public/`, served by `server.ts` (Node 26, Hono) on 127.0.0.1:8790. The server passes `/api/*` and `/events` through to the gateway's visitor socket, `$AIRLOCK_RUN/visitor.sock`. It decides nothing and holds no secret, grant or route. When the socket does not answer, it refuses with `service-down`.

## Run it

Against the real services (from the repository root, `npm run dev` puts the sockets in `run/`):

```sh
npm install && npm start
```

Against the mock gateway, which needs no services:

```sh
npm run dev
```

`npm run dev` starts `dev/mock.mjs` on `web/dev/run/visitor.sock` and the server pointed at it. The mock replays `dev/recordings.json` in the shapes of `services/src/lib/events.ts` and speaks the gateway's visitor API. `MOCK_SPEED` divides its pauses; `MOCK_GRANT_S` sets the grant lifetime (default 30).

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

`node tests/run-room.mjs r3 1280 dark 60000 out.jpg` runs one room in a browser and prints its verdict; set `BASE` to aim it at another server. `web/shots/` holds the screenshots from the last such run: `-real-` against core's services, `-mock-` against the mock.

## What the stage assumes

- It reads event kinds, `by`, enum fields and refusal codes only; English from a service is shown, never matched.
- Room events carry no pass flag, so the stage judges a room from the codes `rooms/README.md` says it must show (`public/rooms.js`, `EXPECT`).
- Room 8's leak is an `egress` event with caller `plain`, verdict `allowed`, routed `paste`.
- A room the gateway does not list in `GET /api/rooms` is shown as not offered, and its Run button stays off.

The look is Halo's (`~/Work/halo-site`), ported. Fonts are OFL (`public/fonts/`). The wallpapers are three Deep Quiet paintings under MIT (`public/walls/LICENSE`, `CREDITS.md`).

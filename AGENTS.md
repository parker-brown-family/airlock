# Airlock

A zero trust harness for AI agents that a visitor can try to break. Nine rooms, one move of the Zero Trust Agent Harness each; real processes, real Ed25519 grants, real bubblewrap containers, fake data. Built after Eric and Davis Broda's "The Zero Trust Agent Harness" (agenticmesh.substack.com, 2026-12-07) and NIST SP 800-207.

Read before working:

1. `docs/plans/airlock/00-status.md`: the grade, the slices, the team, who owns which directory.
2. `docs/contracts/protocol.md`: proposals, grants, refusal codes, events, the visitor API.
3. `docs/contracts/layout.md`: processes, sockets, mounts, directories.
4. `rooms/README.md`: the nine rooms and what each must refuse.

The approved plan page: `~/Work/reports/zero-trust-agents/zero-trust-agents.html` (local to Parker's machine).

## Standing rules

- **The agent never holds a secret, a grant or a route.** Any change that hands one of those to an agent process breaks the point of the project; refuse it, even in a test helper.
- **Fail closed.** A service that cannot reach another refuses with `service-down`. Never default to allow.
- **Unknown is not zero.** A measurement nobody took is `null` and draws as unknown, never as 0.
- **Tests never call Jev or a model.** They replay recorded answers. Calibration runs by hand, labels first, cost stated.
- **No visitor action reaches another visitor.**
- Node 26, TypeScript run directly, Hono, `node:test`. No build step for services.
- The web stage wears Halo's skin (`~/Work/halo-site`: `themes.py`, `src/app.css`, `src/app.js`, `static/fonts/`), the Head Waters look on Terminal Delight's docs shell. Fonts are OFL and come with their licences. Wallpapers go in only with a licence that allows a public repository.
- Deploys are to the far box (`ssh omarchy-bfs`) as user units; nothing needs sudo.

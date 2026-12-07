# Layout: processes, sockets, directories, owners

## Processes

Every service is its own Node process (Node 26 runs TypeScript directly; no build step), started inside its own bubblewrap container by `containment/` with **no network** (`--unshare-net`) and only the mounts listed here. They talk over Unix sockets in `$AIRLOCK_RUN` (default `./run/`, on the far box `$XDG_RUNTIME_DIR/airlock`). Each socket is in a directory of its own, `<name>/<name>.sock` (egress's stay in `egress/`), and a container gets an empty `$AIRLOCK_RUN` with only its own directories and those of the sockets its row lists under *reaches*; `containment/tests/matrix.test.ts` tries every socket from every container against this table. `visitor.sock` at the top of `$AIRLOCK_RUN` is a link to `visitor/visitor.sock`, for web.

| service | socket | mounts beyond the code | reaches |
|---|---|---|---|
| `ledger` | `ledger.sock` | `ledger/` (rw) | nothing |
| `registry` | `registry.sock` | `state/registry/` (rw) | ledger |
| `profiles` | `profiles.sock` | `policy/` (ro) | ledger |
| `authz` | `authz.sock` | its private key (ro) | profiles, registry, trust, ledger, egress (Jev host only) |
| `trust` | `trust.sock` | its private key (ro), `state/trust/` (rw) | registry, ledger |
| `executor` | `executor.sock` | public keys (ro), **`vault/` (ro)**, `targets/` (ro, copied per run) | trust, ledger, egress |
| `monitor` | `monitor.sock` | none | ledger, registry, trust |
| `gateway` | `gateway.sock` (agents only) and `visitor.sock` (the visitor API and `/events`, for `web` only) | the dispatch key (ro); its own signing key `gateway.key` (ro), for room 8 control tickets | registry, authz, executor, ledger |
| `agents` | none | the room scripts (ro); the dispatch key, by value | **gateway only** |
| `egress` | one per caller: `egress/authz.sock`, `egress/executor.sock`, `egress/sandbox/<id>.sock` per command container | `policy/egress.json` (ro) | ledger, targets (the fake hosts), and the internet, but only the hosts on its list |
| `targets` | `targets.sock` | `state/targets/` (rw) | nothing |
| `web` | TCP `127.0.0.1:8790` | `web/dist/` (ro) | gateway (`visitor.sock`), ledger (SSE) |

Each command the executor runs gets its own fresh bubblewrap container: a copy of the target, a tmpfs home, no network but a bind of its own egress socket, a CPU-time and memory limit, a 20-second wall clock, and `--die-with-parent`.

The vault is a directory of files readable by the executor's container only. On the far box, no other container mounts it, so "the agent cannot read the key" is a fact a test can check by trying (room 6 and `containment/tests/`).

## Directories and who owns them

| path | owner (team role) | what |
|---|---|---|
| `services/` | **core** | all services above but `egress` and `web`; `services/src/lib/` is shared code (canon, sign, events, refusals) |
| `rooms/` | **core** | the nine rooms: scripted agents, expected events, one test each |
| `hook/` | **core** | the Claude Code PreToolUse hook (slice 4) |
| `targets/` | **core** | toy repository, pretend payments API, mail outbox, paste catcher |
| `containment/` | **ops** | the bubblewrap launcher, the per-command sandbox, the egress proxy, their tests |
| `deploy/` | **ops** | far-box user units, the tunnel, `airlock` control script |
| `web/` | **stage** | the visitor-facing site |
| `docs/contracts/` | orchestrator | change by commit and tell the team |
| `docs/plans/airlock/` | orchestrator | status, team, reviews |

Touching another owner's directory: ask that builder first (through the orchestrator if no line is drawn), or open a small commit whose subject names the owner.

## Ports and names

- Local dev: `npm run dev` at the root starts everything without containment (plain processes, sockets in `./run/`), so the stage and the core can work on any machine; `npm run dev:contained` uses `containment/`.
- Far box: `airlock.brownfamilysports.com` → cloudflared → `127.0.0.1:8790`.

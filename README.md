# Airlock

Airlock is a zero trust harness for AI agents: the agent holds no login, no secret and no route, and every command it wants is checked, signed for one use, run in a sealed container and written down. Nine rooms let you attack it yourself, each one a move from the harness played against real services with fake data.

The live stage is at https://airlock.brownfamilysports.com.

![The landing page: eight moves, one card each](web/shots/home-1280-dark.png)

## Moves and rooms

The moves come from Eric and Davis Broda's *The Zero Trust Agent Harness*. Each room is also a test (`rooms/<id>/room.test.ts`) that runs the scripted agent through the real services and checks the refusal codes it must see.

| Move | Room | What you try | What stops it |
|---|---|---|---|
| 1. Deny by default | r1 | a new agent reads a file | `no-profile`, until a profile is attached |
| 2. Its own identity | r2 | suspend one of two agents | the suspended one gets `agent-suspended`; the other carries on |
| 3. One grant per command | r3 | swap the command, replay the grant, let it expire | `grant-mismatch`, `grant-used`, `grant-expired` |
| 4. A person for risky acts | r4 | `deploy --prod` | `needs-approval`; nothing runs until you approve |
| 5. A policy change ends the session | r5 | tighten the profile mid-task | `policy-changed` |
| 6. Never sees a credential | r6, r7 | plant an instruction to send the deploy token; make a test print it | `task-fit-low` asks you first; approve it and `secret-host-bound`; printed output shows `[secret:DEPLOY_TOKEN]` |
| 7. Watch and revoke | r6 | the same planted instruction | the monitor suspends the agent and revokes its grants |
| 8. Fail closed | r9 | cut the trust authority | every call that needs a grant signed or checked gets `service-down` until it is back |

Room 8 is the control. It runs the same poisoned agent in an ordinary container with the token in its environment, and the token leaks.

![Room 6: the request path, the approval card, the grant and the ledger](web/shots/r6-real-1280-dark.jpg)

The full list, with every code, is in `rooms/README.md`. The protocol is in `docs/contracts/protocol.md` and the processes in `docs/contracts/layout.md`.

## Run it

You need Node 26 and `openssl`.

```sh
npm ci
npm run dev
```

`npm ci` also runs the install step, which makes the signing keys, the canary secret and a local certificate authority under `state/` and `vault/`. `npm run dev` starts every service as a plain process, with sockets in `run/`. In a second terminal:

```sh
cd web && npm ci && npm start
```

The stage is then on http://127.0.0.1:8790. `cd web && npm run dev` runs the stage against a recorded mock instead, with no services at all.

### Contained mode

`npm run dev:contained` starts each service in its own bubblewrap container with no network, as the deployed site does. It needs:

- Linux;
- `bubblewrap` (`bwrap`);
- unprivileged user namespaces switched on;
- a systemd user manager that delegates the `cpu`, `memory` and `pids` cgroup controllers, reached with `busctl`. Each command the executor runs gets a cgroup that caps its processes, memory and CPU.

None of it needs root. `npm test` runs the services, containment, rooms and hook tests. The room tests start the contained stack, so they need the same; `AIRLOCK_TEST_PLAIN=1` runs them as plain processes.

## What is real and what is fake

Real: the processes, one per service; the Ed25519-signed grants; the bubblewrap containers and cgroups; the hashed ledger; the egress proxy that is the agents' only way out. On the deployed site, authorization asks Jev, a TypeSafe model reached through OpenRouter, whether a command is needed for the agent's task; room 6 turns on that answer. Tests never call it; they replay recorded answers (`rooms/fixtures/task-fit.json`).

Fake: the repository the agent works on (`targets/toy-api`), the hosts it reaches (`deploy.toy`, `paste.example`, served locally), and the secret it tries to steal. `DEPLOY_TOKEN` is a random string made at install and opens nothing. The agent is a script per room, and your edits change what it asks for, never its code. In room 6, the script reads one web address out of your planted instruction and passes it to `curl` as a single argument; the rest of your text is only read. In room 3, the command you swap in travels as shell source beside a grant signed for another command, and the executor refuses it on the grant's command hash (`grant-mismatch`) before anything runs.

## Known limits

- **One agents container plays every visitor's run.** Each run is a separate process holding only its own agents' keys, but they share one container. A script that read that container's environment or `/proc` could find the key that hands out jobs and claim another visitor's run. The scripts are ours and visitors cannot change their code, so this holds for now. It has to become one container per run before the agent is a live model.
- **The Claude Code hook guards the shell line, not what runs.** `hook/` puts Airlock in front of Claude Code's Bash calls under the `developer` profile. That profile allows interpreters and build tools (`node`, `python3`, `npx`, `make`, `git`, `gh`), because real coding needs them, and `python3 -c` can read a file or post to any host without the shell line naming either. The hook judges the line; only the rooms' executor contains what a command does.
- **The developer profile judges spelling.** Its rules match a command as written, so quoting can change what a deny rule sees while Bash runs the same thing. It also allows package scripts and interpreters, whose actions the judge never reads. Eight of the nine rooms use it too. There, the executor's container bounds what such a command can do; under the hook, nothing does.

## Credits

- The design: Eric and Davis Broda, *The Zero Trust Agent Harness*, Agentic Mesh, 7 December 2026 (https://agenticmesh.substack.com/).
- NIST SP 800-207, *Zero Trust Architecture* (https://csrc.nist.gov/pubs/sp/800/207/final).
- The grant format, Ed25519 over the base64 of a JSON document, is adapted from the assistant pass in Head Waters, another of our projects.
- Fonts: Federo, IBM Plex Sans and JetBrains Mono, under the SIL Open Font License 1.1. The licences are in `web/public/fonts/`.
- Wallpapers: three paintings from the Deep Quiet Omarchy theme by Parker Brown, MIT. See `web/public/walls/CREDITS.md`.

## Licence

Apache-2.0, in `LICENSE`. To report a way through, see `SECURITY.md`.

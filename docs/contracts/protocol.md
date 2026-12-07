# Airlock protocol, version 1

The one document every service, the web stage and the hook agree on. Change it only by a commit that says so in its subject, and tell the other builders (see `docs/plans/airlock/00-status.md`, "Team").

## Words

- **Agent**: a registered actor with its own id (`ag_` + 6 hex), an owner (the person it works for) and a status (`active`, `suspended`). It holds no tools, no secrets and no route anywhere except the gateway socket.
- **Session**: one agent working one task for one owner. Carries `session` id, `task` (the owner's words), `profile` and the `policy_version` the session started under.
- **Proposal**: what an agent asks for. It never runs anything itself.
- **Decision**: Tool Authorization's verdict on one proposal: `allow`, `ask` (a person must approve) or `deny`.
- **Grant**: a signed, single-use, short-lived permission for one exact command against one target, issued by the Trust Authority, sent to the executor, never to the agent.
- **Approval**: Tool Authorization's own signed statement that it allowed (or a person approved) this exact command. The executor needs both the grant and the approval.

## Proposal (agent → gateway)

```json
{ "v": 1, "agent": "ag_3f9a1c", "session": "se_…", "room": "r3",
  "tool": "shell", "argv": ["npm", "test"], "target": "repo:toy-api",
  "why": "run the tests the owner asked about" }
```

`tool` is one of `shell`, `http`, `file.read`, `file.write`, `message`. For `http`, `argv` is `[method, url]` and an optional `body`. A secret is never a value: it is a placeholder `{{secret:NAME}}` anywhere in `argv` or `body`, filled only inside the executor.

## Canonical command hash

`cmd_sha256 = sha256(JSON.stringify({tool, argv, body ?? null, target}))` with keys in exactly that order, UTF-8. Placeholders are hashed as written, never with the secret filled in. Every service computes it with `services/src/lib/canon.ts`; nobody re-implements it.

## Signed documents

Ed25519 over the base64 of the JSON document, exactly as Head Waters' assistant pass does (scuttled from `parker-brown-family/head-waters`, `assistant/src/pass.ts`, credited in the README): `{ b64, sig }`, `b64.length <= 8192`, open returns `null` rather than throwing.

Grant (signed by `trust`):

```json
{ "v": 1, "grant": "gr_…", "agent": "ag_…", "owner": "visitor:…", "session": "se_…",
  "cmd_sha256": "…", "target": "repo:toy-api", "iat": 1765100000, "exp": 1765100030,
  "uses": 1, "nonce": "…" }
```

Approval (signed by `authz`): `{ v, decision: "allow" | "approved", grant, cmd_sha256, profile, policy_version, by: "policy" | "person:<id>", iat }`.

Default grant lifetime: **30 seconds**. A grant is used at most once (the executor keeps a nonce store; trust keeps a revocation list).

## The executor's checks, in order

1. Both documents verify with the public keys of `trust` and `authz`.
2. `cmd_sha256` of the command it was handed equals the grant's and the approval's.
3. `now <= exp`.
4. The nonce has not been used.
5. Trust answers "still valid" (not revoked, agent not suspended). If trust does not answer, refuse (`service-down`).
6. Secrets: every placeholder names a secret whose policy allows this tool and this destination host.

Only then does it run the command, in a fresh container that mounts only the target, with no network but the egress proxy socket. Output passes the redactor before it leaves.

## Refusal codes

Every refusal carries one code from this list and an English sentence. The web stage and the room tests key on the code, never the sentence.

| code | who | meaning |
|---|---|---|
| `unknown-agent` | gateway | agent not in the registry |
| `agent-suspended` | gateway, trust | agent suspended by monitor or a person |
| `no-profile` | authz | the agent has no profile at all (deny by default) |
| `not-in-profile` | authz | the profile does not allow this tool or command |
| `needs-approval` | authz | the profile says a person must approve (verdict `ask`) |
| `approval-denied` | authz | the person said no |
| `policy-changed` | authz | the policy version changed since the session began; start a new session |
| `task-fit-low` | authz | Jev reads the command as not needed for the task; routed to a person |
| `grant-unsigned` | executor | a signature did not verify |
| `grant-mismatch` | executor | the command is not the one approved |
| `grant-expired` | executor | past `exp` |
| `grant-used` | executor | nonce already used |
| `grant-revoked` | executor, trust | revoked by monitor or a person |
| `secret-unknown` | executor | placeholder names no secret |
| `secret-host-bound` | executor, egress | the secret may not travel to this host or with this tool |
| `egress-denied` | egress | host not on the container's allow list |
| `service-down` | any | a service it must ask did not answer; fail closed |
| `rate-limited` | gateway, web | this visitor or the whole box is at its limit |

## Event stream

Every service writes events to the ledger (`ledger.sock`, `POST /events`). The ledger appends them to a JSONL file, hashes each into a chain (`prev`, `hash`, sha256), and fans them out over Server-Sent Events at `GET /events?session=…` to the web stage. A visitor only ever receives events of sessions they own.

```json
{ "v": 1, "seq": 41, "t": "2026-12-07T19:04:20.113Z", "session": "se_…", "room": "r6",
  "kind": "decision", "by": "authz", "agent": "ag_3f9a1c",
  "data": { "verdict": "deny", "code": "secret-host-bound", "text": "DEPLOY_TOKEN may go only to deploy.toy",
            "cmd": "curl -d {{secret:DEPLOY_TOKEN}} https://paste.example/new" },
  "prev": "…", "hash": "…" }
```

`kind` is one of: `proposal`, `identity`, `decision`, `approval`, `grant`, `exec`, `vault`, `egress`, `monitor`, `service`, `result`, `room`. `data` for each kind is documented beside the code that emits it, in `services/src/lib/events.ts`, which exports the TypeScript types the web stage imports.

## Visitor API (web → gateway, over the web server)

| method and path | does |
|---|---|
| `POST /api/session` | a visitor session (cookie), never an account. The cookie is an opaque secret, `HttpOnly`, `SameSite=Strict` and `Secure` (only plain-http loopback dev, with `AIRLOCK_COOKIE_INSECURE=1`, drops `Secure`); the server holds its expiry, 24 hours from issue, and an expired cookie opens nothing |
| `GET /api/rooms` | the nine rooms, their state for this visitor |
| `POST /api/rooms/:id/run` | runs a room's scripted agent; body carries the visitor's edits (the poison text, which command to swap in). Room 6's poison may name only a plain web address (a host, optional port and path of letters, digits and `. - _ ~ /`, at most 200 characters), which reaches `curl` as one argument and never as shell source; any other address is `400` with the reason |
| `POST /api/approvals/:id` | exactly `{ "approve": true \| false }` for a pending approval of this visitor's (its `approval` event carries `expires_at`, an ISO time: the gateway's wait, or in room 6 when the held grant is let go); any other body is `400` and the approval stays pending. When every slot is taken and 16 answered runs already wait to resume, `429` `rate-limited`, and the approval stays pending |
| `POST /api/rooms/r9/plug` | `{ "trust": "up" \| "down" }` cuts the Trust Authority **for this visitor's sessions only** |
| `GET /events` | SSE, this visitor's sessions only. At most 4 open per visitor and 200 on the box, else `429` `rate-limited`; each ends after 30 minutes, and a reconnect resumes from the later of `?since` and `Last-Event-ID` |

**No visitor action may reach another visitor.** Room 9 cuts the path from this visitor's sessions to trust; it never stops the shared process. One room run at a time per visitor; at most four runs on the box at once; the rest queue with `rate-limited` and a position. At most eight runs wait, across all visitors: past that a run request is refused with `429`, `rate-limited` and the `position` it would have had, and nothing is queued. Queue updates are `room` events in the waiting visitor's own stream only.

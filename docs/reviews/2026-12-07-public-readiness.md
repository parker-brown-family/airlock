# Public readiness, 2026-12-07

The stage builder's audit before the repository goes public, at `bc7a936` plus the commit that adds this file. It covers every tracked asset and its licence, a secrets scan over the whole history, private details in tracked files and commit messages, and what came from the private Halo site and Head Waters repositories. The stage builder fixed what is in `web/`; everything else is listed for the orchestrator or core, with a verdict.

## Method

- **Secrets.** Neither gitleaks nor trufflehog is installed, so the scan was a grep over `git log --all -p` (every commit, every branch: 45 commits, 1 MB of patches) and over every commit message. Patterns: OpenRouter (`sk-or-v1-`), Anthropic (`sk-ant-`), generic `sk-` keys, GitHub tokens (`ghp_`, `gho_`, `ghs_`, `ghu_`, `ghr_`, `github_pat_`), AWS (`AKIA`), Google (`AIza`), Slack (`xox?-`), PEM private keys, JWTs, Cloudflare tunnel tokens and credentials (`eyJhIjoi`, `AccountTag`, `TunnelSecret`), Cloudflare API tokens, `Bearer` values, `OPENROUTER_API_KEY=` and `AIRLOCK_EDGE_SECRET=` with a value, and quoted 24-character-plus literals assigned to anything named secret, token, key or password. It also checked every 64-character hex string, every file ever added whose name suggests a secret, and every file ever deleted.
- **Private details.** A grep of tracked files and commit messages for `/home/parker`, `~/` paths, the far box's SSH alias, tailnet names (`.ts.net`), private and CGNAT addresses (`10.`, `192.168.`, `100.64/10`), every email address, the private GitHub owners and account names, and the origin hostname, plus a list of every URL in the tree.
- **Licences.** Every non-code file in `git ls-files`, checked against the licence text shipped beside it and, for the paintings, against the source repository's own `LICENSE`. The runtime dependencies' licences were read from their `package.json`.

## Secrets: none found

| What | Result |
|---|---|
| Key and token shapes, whole history | 0 matches, apart from the one below |
| `OPENROUTER_API_KEY=sk-not-a-real-key` | `containment/tests/containment.test.ts`, a fake written into a test's scratch directory. Keep |
| 64-character hex strings | all in `rooms/fixtures/task-fit.json`, where they are SHA-256 keys for recorded Jev answers. Keep |
| `sk-` in commit messages (6) | all inside words such as "task-fit". Keep |
| Files ever added with a secret-like name | none |
| Files added and later deleted | two stage screenshots (`web/shots/r6-mock-1280-dark.jpg`, `web/shots/r6-real-not-offered.jpg`). Keep |
| `.env` | present locally and ignored (`.gitignore`: `.env`, `.env.*`), never committed |
| `run/`, `state/`, `vault/`, `ledger/` | ignored. The signing keys, the canary and the CA are made at install and never committed |
| `web/edge/.dev.vars`, `.wrangler/` | ignored (`web/edge/.gitignore`), never committed |

A grep only finds the shapes it knows. Running gitleaks once (`gitleaks git --log-opts=--all`) before the switch costs a minute and would cover the shapes not listed here.

## Assets and licences

| Asset | Licence | Verdict |
|---|---|---|
| The repository | Apache-2.0 (`LICENSE`, `package.json`) | keep |
| `web/public/fonts/Federo-Regular.woff2` | SIL OFL 1.1, © 2011 Cyreal, Reserved Font Name "Federo"; `OFL-Federo.txt` beside it | keep |
| `web/public/fonts/IBMPlexSans-var.woff2` | SIL OFL 1.1, © 2017 IBM, Reserved Font Name "Plex"; `OFL-IBMPlexSans.txt` beside it | keep |
| `web/public/fonts/jetbrains-mono-latin.woff2` | SIL OFL 1.1, © 2020 The JetBrains Mono Project Authors; `OFL-JetBrainsMono.txt` beside it | keep |
| `web/public/walls/*.webp` (3 paintings, 3 thumbnails) | MIT, © 2026 Parker Brown, from the public Deep Quiet theme; `LICENSE` and `CREDITS.md` beside them. The theme's own `LICENSE` is MIT, though GitHub's licence detector shows none for that repository, probably because the file carries two copyright lines (Parker Brown and Omarchy's). `CREDITS.md` says they were made with OpenAI image generation | keep |
| `web/public/favicon.svg` | ours, hand-drawn for Airlock | keep |
| `web/shots/` (24 images) | ours, headless screenshots of the stage with ids from fresh runs | keep |
| `targets/toy-api/`, `targets/service/` | ours, the fake repository and fake hosts | keep |
| `rooms/fixtures/task-fit.json`, `rooms/fixtures/task-fit-labels.json` | ours: labels, and Jev answers recorded through OpenRouter | keep |
| `hono`, `@hono/node-server` (root and `web/`) | MIT | keep |
| `wrangler` (`web/edge`, dev only) | MIT OR Apache-2.0 | keep |

Each font's Reserved Font Name only binds a modified version. The `.woff2` files are as Halo's site ships them, not subset or renamed by us.

## Private details in tracked files

| Where | What | Verdict |
|---|---|---|
| `AGENTS.md:12`, `docs/plans/airlock/00-status.md:7` | `~/Work/reports/zero-trust-agents/…`, the plan page's path on Parker's machine | **orchestrator**: keep. It names a file, reveals nothing else, and is how the agents find the plan |
| `AGENTS.md:22` | `~/Work/halo-site` | **orchestrator**: keep, or say "Halo's site (private)" |
| `AGENTS.md:23`, `deploy/farbox/README.md` (×4) | `omarchy-bfs`, the far box's SSH alias | **orchestrator**: keep. An alias resolves only through this machine's `~/.ssh/config`. Or move it to `AIRLOCK_HOST` in the script and its README |
| `deploy/farbox/airlock:20` | default `REPO_URL=git@github-bfs:parker-brown-family/airlock.git`, a machine-specific SSH host alias | **orchestrator**: move to config, or default to `https://github.com/parker-brown-family/airlock.git` once public, which needs no key to pull |
| `deploy/farbox/airlock:26`, `web/edge/wrangler.jsonc:13`, `deploy/farbox/README.md:12`, `docs/plans/airlock/airlock.calls.json` | `airlock-origin.phys-see-o.app`, the origin hostname | keep. The origin refuses any request without the edge secret (403), so knowing the name gets nobody in, and the deploy needs it |
| `deploy/farbox/airlock:35–37` | `$HOME/.local/share/headwaters/tools/cloudflared`, a fallback path into Head Waters' tools | **orchestrator**: keep (harmless), or drop the fallback and require `cloudflared` on `PATH` |
| `docs/plans/airlock/00-status.md` | Parker's own words on the build, the team table naming "Claude Opus 5.5" panes | **orchestrator**: keep. A plan file in public is fine; this is a judgement on tone, not on safety |
| `docs/plans/airlock/airlock.calls.json:9` | "the far box cert.pem's API token lists only phys-see-o.app" | keep. It describes what a token can do, not the token |
| `docs/contracts/protocol.md:30`, `services/src/lib/sign.ts:3` | a pointer into the private `parker-brown-family/head-waters` repository | **core**: keep. The link will not open for the public; the credit is the point. Optionally reword to "Head Waters, another of our projects (private)" |
| `web/pages/build.mjs`, `index.body.html`, `how.body.html`, the built pages | `https://github.com/parker-brown-family/airlock` | keep. It is the public address once the switch is made |
| `web/server.ts`, `web/edge/` | `airlock.brownfamilysports.com` | keep. It is the public address |
| All 45 commits | author `Parker Brown <parker@brownfamilysports.com>` | **orchestrator**: keep. It is the business identity the house rules assign to this remote, and changing it means rewriting every commit. Any later commits could use GitHub's noreply address if Parker prefers |
| Tailnet names, private or CGNAT addresses, other emails, `/home/parker` | none in any tracked file, any commit or any message | — |

## Copied from the private repositories

| Copied | From | Verdict |
|---|---|---|
| `web/public/app.css`, `app.js`, `boot.js` | Halo's site (`src/app.css`, `src/app.js`, `themes.py`), ported: the glass look, the five palettes, light and dark | keep. It is Parker's own styling code, already served to every browser that opens Halo's site, and it carries no content, endpoints or names from Halo. Publishing it under Apache-2.0 here is Parker's call; the files say where they came from |
| `web/public/fonts/` | Halo's site, unchanged | keep (OFL, above) |
| `web/public/walls/*.webp` | Halo's site, which got them from the public Deep Quiet theme | keep (MIT, above) |
| `services/src/lib/sign.ts` | Head Waters' assistant pass (`assistant/src/pass.ts`), scuttled: Ed25519 over the base64 of a JSON document | **core**: keep. Seventy lines of Parker's own signing code over `node:crypto`, with no Head Waters keys, hosts or data |

No content, data, text, competition material or credentials from Halo or Head Waters were found in any tracked file.

## Fixed in `web/` by this audit

- `web/edge/README.md` said to write the edge secret into `~/.config/airlock/edge.env` over `ssh omarchy-bfs`. The deploy script now owns that (`airlock edge-secret`), so the README points to `deploy/farbox/` and names no host. `web/edge/wrangler.jsonc`'s comment says the same.
- `web/README.md` gave Halo's site as `~/Work/halo-site`; it now says the look is ported from Halo's site, a private repository of ours.

## Before the switch

These come from this audit and from the open review findings. None of them is in `web/`.

1. **Turn on private vulnerability reporting** (Settings → Code security → Private vulnerability reporting, or `gh api -X PUT repos/parker-brown-family/airlock/private-vulnerability-reporting`) as soon as the repository is public. `SECURITY.md` sends reporters there, and the flow does not exist until it is switched on.
2. **The second review's open findings.** `docs/reviews/2026-12-07-sol-m2.md` findings 1, 2, 3, 6 and 9, and the stage builder's room 9 finding (s2), had no commit naming them at `316529b` (room 1, finding 5, landed just before). Finding 3 matters most once the code is readable: any caller that reaches the executor can label itself room 8 and be given every vault value with scanning off. The value is only the canary, but `SECURITY.md` invites people to look.
3. **Run gitleaks once** over the full history, as above.
4. The orchestrator's verdicts in the private-details table.

# Airlock — status

**Grade: 6 of 10.** Public, and it makes security claims, so a wrong claim is embarrassing; the data is fake and nothing it touches is real. That buys one plan page and one approval.

| Gate | Doc | State |
|---|---|---|
| Plan (one page) | `~/Work/reports/zero-trust-agents/zero-trust-agents.html` | APPROVED 2026-12-07: "Good findings … go ahead and build it all", then "concur all per your HTML doc". Name confirmed: Airlock. All seven calls concurred. |

Parker's words on the build, 2026-12-07: *"you are an Orchestrator. Go ahead and build it all."* *"use our modern, up-to-date web design as used in the Halo web application."* *"Use Sol 6.2 for review."*

## Slices

| # | What a person can do after it | Owner | State |
|---|---|---|---|
| 1 | Tracer: room 3 runs end to end on the far box: one real grant, one real container, the swapped command refused | core + stage | DONE 2026-12-07 |
| 2 | All nine rooms run, each a passing test | core | DONE 2026-12-07: 9 rooms, each a test |
| 3 | Vault and egress proxy contained; then the same proxy closes Head Waters' outbound door (head-waters issue 39) | core, then the Head Waters port by later order | DONE 2026-12-07: contained; Head Waters fenced (PrivateNetwork + gate), deployed, issue 39 closed with the probe |
| 4 | Claude Code hook: our coding agents propose through Airlock; risky commands come back as a question | core | DONE 2026-12-07: fail-closed guard (8 s), recorded stall run; installing it into Parker's Claude Code is his call |
| 5 | Public site at airlock.brownfamilysports.com, rate limited, repository public | orchestrator + stage | DONE 2026-12-07: live at https://airlock.brownfamilysports.com (Worker, 20 API calls / 10 s), repository public, private vulnerability reporting on |

## Team (Threshing Floor, team "Airlock")

| role | program | owns |
|---|---|---|
| orchestrator | this pane (Claude Opus 5.5) | contracts, plan, integration, deploy and the Head Waters port by later order, the closing brief |
| core | Claude Opus 5.5, high | `services/`, `rooms/`, `targets/`, `hook/`, `containment/` |
| stage | Claude Opus 5.5, high | `web/` |
| review | `codex exec -m gpt-6.2-sol` from the orchestrator's pane (Parker's choice, 2026-12-07), handed the diff, one round per milestone | read-only |

The plan was four panes (core, stage, ops, reviewer). The window had two of its eight agent seats free on 2026-12-07, so core took ops' containment work, and the review runs as a command instead of a pane.

Estimate: about 35 million tokens read across the three builders, plus the reviews.

## Rules for this repository

- Contracts first: `docs/contracts/protocol.md` and `layout.md`. Refusal codes and event kinds are the interface; nobody keys on English sentences.
- Commit small, by path (never `commit -a`), with the house three-paragraph message for anything carrying a decision. No AI attribution trailers.
- Push to `main` after local tests pass. No pipeline gates; the far box is the host, not a gate.
- The repository went **public on 2026-12-07** after gitleaks over every commit and the public-readiness audit (`docs/reviews/2026-12-07-public-readiness.md`). Before it went public: Before it goes public: secrets scan, no far-box hostnames or tailnet names in code, licence check on every asset.
- Nothing here ever holds a real secret. The canary is generated at install.

## Reviews

Three Sol 6.2 rounds, every finding fixed with a test that fails on the old code: `docs/reviews/2026-12-07-sol-m1.md` (11), `2026-12-07-sol-m2.md` (11, plus the stage builder's 2), `2026-12-07-sol-m3-public.md` (the public layer, five questions). Closing brief: `~/Work/reports/zero-trust-agents/airlock-built.html`.

Post-hoc grade: 6 still fits. The one plan page and one approval were enough; the reviews, not more gates, caught what mattered.

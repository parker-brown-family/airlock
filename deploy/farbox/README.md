# Airlock on the far box

Airlock runs as five systemd user units on the far box. Nothing needs sudo: bubblewrap with unprivileged user namespaces gives each service an empty network, and the user manager delegates the cgroup controllers that cap each command.

| unit | does |
|---|---|
| `airlock-stack` | every service, each in its own container (`node services/src/dev.ts --contained`) |
| `airlock-web` | the stage on 127.0.0.1:8790; refuses any request without the edge header |
| `airlock-tunnel` | Airlock's own Cloudflare tunnel: the origin hostname to 127.0.0.1:8790 |
| `airlock-follow.timer` | every two minutes, deploy the newest main, smoke-test, roll back on failure |

The public address is a Cloudflare Worker on `airlock.brownfamilysports.com` (`web/edge/`), which adds the edge header and forwards to the origin hostname. The far box's tunnel login can only manage `phys-see-o.app`, hence the split (see the edge call in `docs/plans/airlock/airlock.calls.json`).

## First install

```bash
scp deploy/farbox/airlock omarchy-bfs:/tmp/airlock && ssh omarchy-bfs 'bash /tmp/airlock install'
```
```bash
grep '^OPENROUTER_API_KEY=' .env | ssh omarchy-bfs 'umask 077; cat > ~/.local/share/airlock/.env'
```
```bash
ssh omarchy-bfs '~/airlock/deploy/farbox/airlock tunnel'
```
```bash
ssh omarchy-bfs '~/airlock/deploy/farbox/airlock edge-secret' | (cd web/edge && npx -y wrangler@4 secret put AIRLOCK_EDGE_SECRET)
```

The second line copies the Jev key without printing it; egress is the only container that mounts it. The last line moves the edge secret from the far box to the Worker, again without printing it.

## Day to day

`airlock status`, `airlock logs stack`, `airlock follow` (what the timer runs), `airlock down`, `airlock up`.

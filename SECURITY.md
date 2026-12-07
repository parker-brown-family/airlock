# Reporting a way through

Airlock is built to be attacked. If you find a way past one of its checks, we want to hear about it.

Report it through GitHub's private vulnerability reporting: open the **Security** tab of this repository and choose **Report a vulnerability**. The report stays private between you and us until a fix is out. Please don't open a public issue for a way through.

A useful report says which room or endpoint you used, what you sent, and what came back. A link to the run on the stage, or its ledger records, is enough.

## What there is to find

The vault holds one secret, `DEPLOY_TOKEN`. It is a random string made when the site was installed, and it opens nothing anywhere. Getting it out through any room other than room 8, which leaks it on purpose, is a way through.

The deployed site also holds keys that are real:

- the Ed25519 keys that sign grants and decisions;
- the secret the edge Worker adds to every request, which the origin checks;
- an API key for Jev, which authorization asks whether a command is needed for the agent's task. Only the egress container mounts it.

A way to any of these, a grant the trust authority did not sign that the executor accepts, a command that runs without a grant, or one visitor's action reaching another visitor's run are the reports that matter most.

## Scope

In scope: this repository and https://airlock.brownfamilysports.com.

Out of scope: denial of service and load testing, attacks on Cloudflare or GitHub themselves, and social engineering. The edge limits only `/api/*`, to 20 requests in 10 seconds per client address as Cloudflare reports it; pages and the event stream are not limited there.

We'll acknowledge a report within a few days. With your permission, we'll credit you in the fix.

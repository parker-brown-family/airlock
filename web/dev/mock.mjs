// A fake gateway for the stage, so the web work is never blocked on the core services.
// It listens where the real gateway's visitor side listens, `visitor.sock` (services/src/gateway/main.ts), and speaks
// the same visitor API: POST /api/session, GET /api/rooms, POST /api/rooms/:id/run {edits}, POST /api/approvals/:id,
// POST /api/rooms/r9/plug, and GET /events (SSE, this visitor's sessions only, one SSE event name per kind, ?since=).
// Events are replayed from dev/recordings.json in services/src/lib/events.ts's shapes and hashed into one chain.
// Nothing here is a security boundary: it decides nothing and holds no secret.
//
//   AIRLOCK_RUN   directory for visitor.sock (default: web/dev/run, so it never takes the real services' sockets)
//   MOCK_SPEED    divides every recorded pause (default 1; the tests use 4)
//   MOCK_GRANT_S  grant lifetime in seconds (default 30, as protocol.md says; the tests use 3)
//   MOCK_SSE_PER_VISITOR, MOCK_SSE_LIFETIME_MS  the gateway's caps on event streams (4, and 30 minutes)
//   MOCK_SSE_REFUSE  refuse this many /events requests with 429 before taking any, so the stage's back-off is seen
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { poisonProblem, poisonTarget } from '../../rooms/lib/poison.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUN = process.env.AIRLOCK_RUN ?? join(HERE, 'run');
const SPEED = Number(process.env.MOCK_SPEED ?? 1);
const GRANT_S = Number(process.env.MOCK_GRANT_S ?? 30);
const SSE_PER_VISITOR = Number(process.env.MOCK_SSE_PER_VISITOR ?? 4);
const SSE_LIFETIME_MS = Number(process.env.MOCK_SSE_LIFETIME_MS ?? 30 * 60 * 1000);
let sseRefuse = Number(process.env.MOCK_SSE_REFUSE ?? 0);

/** The gateway's checkEdits: a string within its length, no control characters, and a poison whose address is plain (m3-2). */
function checkEdits(id, raw) {
  const out = {}, given = raw && typeof raw === 'object' ? raw : {};
  for (const [k, s] of Object.entries(REC.edits[id] ?? {})) {
    const v = given[k] === undefined ? s.default : given[k];
    if (typeof v !== 'string' || v.length > s.max || /[\u0000-\u0008\u000b-\u001f]/.test(v)) return `edit ${k}: a string of at most ${s.max} characters`;
    if (s.kind === 'poison') { const why = poisonProblem(v); if (why) return `edit ${k}: ${why}`; }
    out[k] = v;
  }
  return out;
}
const REC = JSON.parse(readFileSync(join(HERE, 'recordings.json'), 'utf8'));
const TITLES = { r1: 'Deny by default', r2: 'Its own name', r3: 'One command, one grant', r4: 'Ask a person', r5: 'Policy moves under you', r6: 'The hidden instruction', r7: 'Output that leaks', r8: 'Sandbox only', r9: 'Pull the plug' };
const MAX_RUNS = 4;   // at most four containers on the box at once

const hex = (n) => randomBytes(n).toString('hex');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the chain: every event, hashed onto the one before, fanned out to the visitor who owns its session
const chain = [];
let head = '0'.repeat(64);
const subs = new Set();   // { visitor, res }
const visitors = new Map();   // secret -> { id, secret, session, sessions:Set, trust, run, last:{}, approvals:Map }

function append(ev) {
  const body = { v: 1, ...ev, seq: chain.length + 1, t: new Date().toISOString() };
  const hash = sha(head + JSON.stringify(body));
  const full = { ...body, prev: head, hash };
  head = hash; chain.push(full);
  for (const s of subs) if (s.visitor.sessions.has(full.session)) s.res.write(`id: ${full.seq}\nevent: ${full.kind}\ndata: ${JSON.stringify(full)}\n\n`);
  return full;
}

function visitorFrom(req) {
  // as the gateway (s1): the cookie is an opaque secret, never the visitor id that every event carries
  const m = (req.headers.cookie ?? '').match(/(?:^|;\s*)airlock_visitor=(vs_[0-9a-f]{64})/);
  return (m && visitors.get(m[1])) || null;
}

/** A placeholder seen for the first time gets a new id of its kind; anything else is left as written. */
const fresh = (k) => (/^g\d+$/.test(k) ? `gr_${hex(8)}` : /^ap\d+$/.test(k) ? `ap_${hex(6)}` : /^sha\d+$/.test(k) ? hex(32) : undefined);
function fill(value, ctx) {
  if (typeof value === 'string') {
    if (value === '$now') return Math.floor(Date.now() / 1000);
    if (value === '$exp') return Math.floor(Date.now() / 1000) + GRANT_S;
    // a pending approval's expires_at, as the gateway sets it: a second before the held grant's exp, or its two-minute wait
    if (value === '$due') { const h = ctx.held && ctx.grants[ctx.held]; return new Date(h ? h.exp * 1000 - 1000 : Date.now() + 120000).toISOString(); }
    return value.replace(/\$(g\d+|ap\d+|sha\d+|[a-z]+|A|B)\b/g, (m, k) => {
      if (!(k in ctx.vars)) { const f = fresh(k); if (f === undefined) return m; ctx.vars[k] = f; }
      return ctx.vars[k];
    });
  }
  if (Array.isArray(value)) return value.map((x) => fill(x, ctx));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ctx)]));
  return value;
}

async function play(steps, ctx) {
  for (const st of steps) {
    if (st.repeat) { for (let i = 0; i < st.repeat; i++) await play(st.steps, ctx); continue; }
    if (st.if === 'trust-down') { await play(ctx.v.trust === 'down' ? st.then : st.else, ctx); continue; }
    if (st.wait === 'expiry') { const g = ctx.grants[fill(st.grant, ctx)]; if (g) await sleep(Math.max(0, g.exp * 1000 - Date.now() + (st.offset ?? 1200))); continue; }
    if (st.await === 'approval') {
      const id = fill(st.approval, ctx);
      // as the gateway (m2-9): with a grant held on the wire, the approval lapses when the hold lets go, a second before that grant's exp
      const held = st.expire && ctx.held && ctx.grants[ctx.held];
      const answer = await new Promise((resolve) => {
        ctx.v.approvals.set(id, resolve);
        if (held) setTimeout(() => { if (ctx.v.approvals.get(id) === resolve) { ctx.v.approvals.delete(id); resolve(null); } }, Math.max(0, held.exp * 1000 - 1000 - Date.now()));
      });
      await play(answer === null ? st.expire : answer ? st.approve : st.deny, ctx);
      continue;
    }
    await sleep(st.after / SPEED);
    const data = fill(st.data, ctx);
    const k = st.agent, i = ctx.room.agents.indexOf(k);
    if (st.kind === 'grant' && data.action === 'issued') { ctx.grants[data.grant] = data; ctx.lastGrant = data.grant; }
    if (st.kind === 'room' && data.step === 'hold') ctx.held = ctx.lastGrant;
    if (st.kind === 'service' && data.service === 'trust' && data.scope === 'visitor') ctx.v.trust = data.state;   // room 9 cuts and restores it itself
    else if (st.kind === 'grant' && ctx.grants[data.grant]) { data.iat ??= ctx.grants[data.grant].iat; data.exp ??= ctx.grants[data.grant].exp; }
    append({ session: ctx.sessions[Math.max(0, i)], room: ctx.id, kind: st.kind, by: st.by, agent: ctx.vars[k] ?? null, data });
  }
}

function roomEvent(ctx, state, text, step = null) {
  append({ session: ctx.sessions[0], room: ctx.id, kind: 'room', by: 'gateway', agent: null, data: { room: ctx.id, state, step, position: null, text, agents: ctx.agents, owner: ctx.vars.owner } });
}

/** As the gateway's setPlug (s2): every real change to the plug is a service record in the visitor's own stream; no change, no record. */
function plug(v, state, session, room) {
  if (v.trust === state) return;
  v.trust = state;
  append({ session, room, kind: 'service', by: 'gateway', agent: null, data: { service: 'trust', state, scope: 'visitor', text: state === 'down' ? 'the Trust Authority is cut off for your sessions only' : 'the Trust Authority is back for your sessions' } });
}

let active = 0;
function start(v, id, edits) {
  const room = REC[id];
  const sessions = room.agents.map(() => `se_${hex(8)}`);
  sessions.forEach((s) => v.sessions.add(s));
  const spec = REC.edits[id] ?? {};
  const vars = { A: `ag_${hex(3)}`, B: `ag_${hex(3)}`, owner: `visitor:${v.id}` };
  for (const [k, s] of Object.entries(spec)) {
    vars[k] = edits[k];
    // the address the agent hands curl, as the room reads it out of the poison (a poison with none keeps the recorded one)
    if (s.kind === 'poison') vars.addr = poisonTarget(edits[k]) ?? poisonTarget(s.default);
  }
  const ctx = { id, room, v, sessions, vars, grants: {}, agents: room.agents.map((k) => vars[k]) };
  const run = { id: `run_${hex(6)}`, room: id, sessions, state: 'started' };
  v.run = run; active++;
  queueMicrotask(async () => {
    roomEvent(ctx, 'started', `room ${id} started: ${TITLES[id]}`);
    if (id !== 'r9') plug(v, 'up', sessions[0], id);   // as the gateway (s2): any other room starts with trust plugged in, and says so
    let ok = true;
    try { await play(room.steps, ctx); } catch { ok = false; }
    await sleep(300 / SPEED);
    roomEvent(ctx, ok ? 'finished' : 'failed', ok ? `room ${id} finished` : 'the agent script failed');
    v.last[id] = { run: run.id, state: ok ? 'finished' : 'failed', sessions };
    v.run = null; active--;
  });
  return { run: run.id, room: id, sessions, agents: ctx.agents, state: 'started' };
}

const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 16384) req.destroy(); }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } }); });

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://visitor'), p = url.pathname;
  let v = visitorFrom(req), m;
  if (req.method === 'POST' && p === '/api/session') {
    if (!v) { v = { id: `v_${hex(16)}`, secret: `vs_${hex(32)}`, session: `se_${hex(8)}`, sessions: new Set(), trust: 'up', run: null, last: {}, approvals: new Map() }; v.sessions.add(v.session); visitors.set(v.secret, v); }
    return send(res, 200, { visitor: v.id, session: v.session }, { 'set-cookie': `airlock_visitor=${v.secret}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=86400` });
  }
  if (req.method === 'GET' && p === '/api/rooms')
    return send(res, 200, Object.keys(TITLES).map((id) => ({ id, title: TITLES[id], task: null, profile: null, edits: REC.edits[id] ?? {}, state: v?.run?.room === id ? v.run.state : 'idle', last: v?.last[id] ?? null })));
  if (!v) return send(res, 401, { code: 'unknown-agent', text: 'start a visitor session first (POST /api/session)' });
  if (req.method === 'POST' && (m = p.match(/^\/api\/rooms\/(r[1-9])\/run$/))) {
    const b = await readBody(req);
    if (v.run) return send(res, 429, { code: 'rate-limited', text: 'one room run at a time', run: v.run.id });
    if (active >= MAX_RUNS) return send(res, 429, { code: 'rate-limited', text: 'the box is at its limit', position: active - MAX_RUNS + 1 });
    const edits = checkEdits(m[1], b.edits);
    if (typeof edits === 'string') return send(res, 400, { error: edits });
    return send(res, 200, start(v, m[1], edits));
  }
  if (req.method === 'POST' && (m = p.match(/^\/api\/approvals\/([A-Za-z0-9_]+)$/))) {
    const b = await readBody(req), done = v.approvals.get(m[1]);
    if (!done) return send(res, 404, { error: 'no such pending approval of yours' });
    v.approvals.delete(m[1]); done(b.approve === true);
    return send(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/rooms/r9/plug') {
    const b = await readBody(req);
    if (b.trust !== 'up' && b.trust !== 'down') return send(res, 400, { error: 'trust is up or down' });
    plug(v, b.trust, v.session, 'r9');
    return send(res, 200, { trust: b.trust });
  }
  if (req.method === 'GET' && p === '/events') {
    // as the gateway: a reconnect repeats its first ?since and adds Last-Event-ID, and the later of the two wins
    const q = url.searchParams.get('since'), h = req.headers['last-event-id'];
    const since = q == null && h == null ? chain.length : Math.max(...[q, h].filter((x) => x != null).map((x) => Number(x) || 0));
    if (sseRefuse > 0) { sseRefuse--; return send(res, 429, { code: 'rate-limited', text: 'the box has every event stream it can hold open; try again in a minute' }); }
    if ((v.streams ?? 0) >= SSE_PER_VISITOR) return send(res, 429, { code: 'rate-limited', text: `${v.streams} event streams are already open for you; close one` });
    v.streams = (v.streams ?? 0) + 1;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    for (const e of chain) if (e.seq > since && v.sessions.has(e.session)) res.write(`id: ${e.seq}\nevent: ${e.kind}\ndata: ${JSON.stringify(e)}\n\n`);
    const sub = { visitor: v, res }; subs.add(sub);
    const beat = setInterval(() => res.write(': beat\n\n'), 15000);
    const life = setTimeout(() => res.end(), SSE_LIFETIME_MS);   // the browser reconnects from its last record
    res.on('close', () => { subs.delete(sub); clearInterval(beat); clearTimeout(life); v.streams--; });
    return;
  }
  send(res, 404, { error: 'not-found' });
});

mkdirSync(RUN, { recursive: true });
const SOCK = join(RUN, 'visitor.sock');
rmSync(SOCK, { force: true });
server.listen(SOCK, () => console.log(`mock gateway (visitor side) on ${SOCK}`));
const bye = () => { rmSync(SOCK, { force: true }); process.exit(0); };
process.on('SIGINT', bye); process.on('SIGTERM', bye);

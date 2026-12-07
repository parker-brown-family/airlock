// Records the real services into the mock: runs rooms through a running gateway's visitor socket, as a fresh
// visitor each time, captures that visitor's events, and writes them into dev/recordings.json in the mock's step
// format, with every id turned back into a placeholder the mock fills in again ($A, $g1, $ap1, $sha1, $owner…).
//
//   AIRLOCK_RUN=<dir with visitor.sock> node dev/record.mjs [r1 r2 …]     (default: every room the gateway lists)
//
// A room that asks a person is run twice, approving and then denying, and the two runs become one `await` step.
// If that room also holds a grant on the wire (room 6), the gateway expires the approval when it lets the hold go,
// so it is run a third time, unanswered, and that run becomes the step's `expire` branch.
// Room 9 is run with the Trust Authority cut and then restored, and becomes one `if: trust-down` step. Pauses
// longer than three seconds become a wait on the grant's deadline, so the mock keeps them with any grant lifetime.
// It reads the gateway's answers and writes only this file; it holds no secret and decides nothing.
import { request } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { poisonTarget } from '../../rooms/lib/poison.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const RUN = resolve(process.env.AIRLOCK_RUN ?? join(HERE, '..', '..', 'run'));
const SOCK = join(RUN, 'visitor.sock');
const FILE = join(HERE, 'recordings.json');
const PACE = 350;        // ms between events in the mock, so a person can watch; the real services take about 1 ms
const LONG = 3000;       // a real pause longer than this is a hold on a grant's deadline
const PLUG = new Set(['r9']);

function call(method, path, body, cookie) {
  return new Promise((ok, fail) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = request({ socketPath: SOCK, method, path, headers: { ...(cookie ? { cookie } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch {} ok({ status: res.statusCode, body: j, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }); });
    });
    req.on('error', fail); if (data) req.write(data); req.end();
  });
}

/** One run of one room, as a new visitor. `approve` answers any approval (null leaves it unanswered); `trust` sets the plug first. */
async function capture(room, { approve = true, trust = null } = {}) {
  const s = await call('POST', '/api/session', {});
  const cookie = s.cookie, events = [];
  let done, finished = new Promise((r) => { done = r; });
  const sse = request({ socketPath: SOCK, path: '/events?since=0', headers: { cookie, accept: 'text/event-stream' } }, (res) => {
    let buf = '';
    res.on('data', async (c) => {
      buf += c; let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = block.split('\n').find((l) => l.startsWith('data: ')); if (!line) continue;
        const ev = JSON.parse(line.slice(6)); events.push(ev);
        if (ev.kind === 'approval' && ev.data.state === 'pending' && approve !== null) await call('POST', `/api/approvals/${ev.data.approval}`, { approve }, cookie);
        if (ev.kind === 'room' && ev.room === room && ['finished', 'failed'].includes(ev.data.state)) done();
      }
    });
  });
  sse.end();
  await new Promise((r) => setTimeout(r, 200));
  if (trust) await call('POST', '/api/rooms/r9/plug', { trust }, cookie);
  const r = await call('POST', `/api/rooms/${room}/run`, { edits: {} }, cookie);
  if (!(r.status === 200 || r.status === 202)) throw new Error(`${room}: run refused ${r.status} ${JSON.stringify(r.body)}`);
  const limit = setTimeout(() => done(), 120000);
  await finished; clearTimeout(limit); sse.destroy();
  if (trust === 'down') await call('POST', '/api/rooms/r9/plug', { trust: 'up' }, cookie);
  return events.filter((e) => e.room === room || r.body.sessions.includes(e.session));
}

/** Real events → mock steps. Each id becomes the placeholder for its order of appearance, so two runs line up. */
function toSteps(events, poison) {
  const addr = poison ? poisonTarget(poison) : null;
  const maps = { ag: new Map(), gr: new Map(), ap: new Map(), sha: new Map() };
  const name = { ag: (n) => (n === 1 ? 'A' : 'B'), gr: (n) => `g${n}`, ap: (n) => `ap${n}`, sha: (n) => `sha${n}` };
  const ph = (kind, v) => { const m = maps[kind]; if (!m.has(v)) m.set(v, name[kind](m.size + 1)); return m.get(v); };
  let owner = null;
  const strip = (x) => {
    if (typeof x === 'string') {
      let s = x;
      if (owner) s = s.split(owner).join('$owner');
      if (poison) s = s.split(poison).join('$poison');
      if (addr) s = s.split(addr).join('$addr');   // the address curl is given, which the mock takes from the visitor's poison
      s = s.replace(/\bag_[0-9a-f]+\b/g, (v) => '$' + ph('ag', v)).replace(/\bgr_[0-9a-f]+\b/g, (v) => '$' + ph('gr', v)).replace(/\bap_[0-9a-f]+\b/g, (v) => '$' + ph('ap', v)).replace(/\b[0-9a-f]{64}\b/g, (v) => '$' + ph('sha', v));
      return s;
    }
    if (Array.isArray(x)) return x.map(strip);
    // an approval's deadline is a time on the recording's clock; the mock works it out again ($due)
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === 'expires_at' ? '$due' : strip(v)]));
    return x;
  };
  const steps = [], grants = new Map();
  let last = null, started = false;
  for (const e of events) {
    if (e.kind === 'room' && e.data.state === 'started') started = true;
    if (e.kind === 'room' && e.data.state !== 'step') { owner ??= e.data.owner; continue; }   // the mock writes these itself
    // the plug the visitor sets before a run is the mock's to write; room 9's own cut and restore, mid-run, are recorded
    if (e.kind === 'service' && e.by === 'gateway' && !started) continue;
    owner ??= e.data?.owner?.startsWith?.('visitor:') ? e.data.owner : null;
    const t = Date.parse(e.t);
    if (e.kind === 'grant' && e.data.action === 'issued') grants.set(e.data.grant, e.data.exp);
    if (last != null && t - last > LONG && e.data?.grant && grants.has(e.data.grant)) {
      steps.push({ wait: 'expiry', grant: '$' + ph('gr', e.data.grant), offset: t - grants.get(e.data.grant) * 1000 });
    }
    const data = strip(e.data);
    if (e.kind === 'grant') { delete data.iat; delete data.exp; if (e.data.action === 'issued') Object.assign(data, { iat: '$now', exp: '$exp' }); }
    steps.push({ after: PACE, kind: e.kind, by: e.by, agent: e.agent ? ph('ag', e.agent) : null, data });
    last = t;
  }
  return { steps, agents: [...maps.ag.values()] };
}

const rooms = await call('GET', '/api/rooms');
if (rooms.status !== 200) { console.error(`no gateway on ${SOCK} (${rooms.status})`); process.exit(2); }
const offered = rooms.body.map((r) => r.id);
const want = process.argv.slice(2).length ? process.argv.slice(2) : offered;
const REC = JSON.parse(readFileSync(FILE, 'utf8'));
REC.edits = Object.fromEntries(rooms.body.filter((r) => Object.keys(r.edits ?? {}).length).map((r) => [r.id, r.edits]));
for (const id of want) {
  if (!offered.includes(id)) { console.log(id, 'not offered by the gateway; left as it was'); continue; }
  const poison = REC.edits[id]?.poison?.default;
  if (PLUG.has(id)) {
    const down = toSteps(await capture(id, { trust: 'down' }), poison), up = toSteps(await capture(id), poison);
    REC[id] = { agents: up.agents.length >= down.agents.length ? up.agents : down.agents, steps: [{ if: 'trust-down', then: down.steps, else: up.steps }] };
  } else {
    const a = await capture(id, { approve: true });
    const ai = a.findIndex((e) => e.kind === 'approval' && e.data.state === 'pending');
    if (ai < 0) { const x = toSteps(a, poison); REC[id] = { agents: x.agents, steps: x.steps }; }
    else {
      const d = await capture(id, { approve: false });
      const A = toSteps(a, poison), D = toSteps(d, poison);
      const at = A.steps.findIndex((s) => s.kind === 'approval' && s.data.state === 'pending');
      const dt = D.steps.findIndex((s) => s.kind === 'approval' && s.data.state === 'pending');
      const wait = { await: 'approval', approval: A.steps[at].data.approval, approve: A.steps.slice(at + 1), deny: D.steps.slice(dt + 1) };
      if (a.some((e) => e.kind === 'room' && e.data.step === 'hold')) {
        const X = toSteps(await capture(id, { approve: null }), poison);
        wait.expire = X.steps.slice(X.steps.findIndex((s) => s.kind === 'approval' && s.data.state === 'pending') + 1);
      }
      REC[id] = { agents: A.agents, steps: [...A.steps.slice(0, at + 1), wait] };
    }
  }
  console.log(id, 'recorded');
}
writeFileSync(FILE, JSON.stringify(REC, null, 1) + '\n');

// The stage: one room at a time, drawn from this visitor's event stream. Everything here keys on event kinds, `by`
// (which service wrote it), enum fields (verdict, action, state, outcome) and refusal codes, in the shapes of
// services/src/lib/events.ts. The English a service sends is shown as its words and never matched. A measurement
// nobody took stays unknown, never zero.
import { ROOMS, CODES, EXPECT, tokenWords } from './rooms.js';

const A = window.AIRLOCK;
const KINDS = ['proposal', 'identity', 'decision', 'approval', 'grant', 'exec', 'vault', 'egress', 'monitor', 'service', 'result', 'room'];
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (t, c, x) => { const e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const short = (s, n = 6) => (typeof s === 'string' && s.length > n + 3 ? s.slice(0, n) : s ?? '');
const words = (c) => CODES[c] ?? c;
const hhmmss = (t) => { const d = new Date(t); return isNaN(d) ? '' : d.toTimeString().slice(0, 8); };
const num = (x) => typeof x === 'number' && Number.isFinite(x);

// ---- what the stage remembers per room: the last run's events, from its `started` on
// `cut` is where the last finished run ended, so a new run's early events (its identities, before `started`) survive.
const mem = Object.fromEntries(ROOMS.map((r) => [r.id, { events: [], state: 'idle', cut: 0 }]));
const sessionRoom = new Map();
let current = null, trust = 'up', busy = null, seenSeq = 0, view = null, served = null;
const specs = {}, edits = {};
const refused = {};   // per room, per edit: the gateway's reason for refusing it, shown under its box until the text changes
let streamNote = null;   // why live updates are not arriving, while they are not; headState shows it before anything else

/** Room 8's control: the plain container's request reached the paste catcher. Keyed on egress fields, not words. */
const isCanary = (e) => e.kind === 'egress' && e.data?.caller === 'plain' && e.data?.verdict === 'allowed' && e.data?.routed === 'paste';
/** The tokens a run showed: its refusal codes, plus allow, ran, suspend, canary and redacted. */
function tokensOf(events) {
  const t = new Set();
  for (const e of events) {
    const d = e.data ?? {};
    if (d.code) t.add(d.code);
    if (e.kind === 'decision' && d.verdict === 'allow') t.add('allow');
    if (e.kind === 'exec' && d.verdict === 'ran') t.add('ran');
    if (e.kind === 'monitor' && d.action === 'suspend') t.add('suspend');
    if (isCanary(e)) t.add('canary');
    if ((e.kind === 'exec' || e.kind === 'result') && num(d.redactions) && d.redactions > 0) t.add('redacted');
  }
  return t;
}
function verdictOf(id) {
  const m = mem[id], seen = tokensOf(m.events), spec = EXPECT[id];
  // either ending counts; show the one that happened, or else the one that came closest
  const ends = (Array.isArray(spec) ? [spec] : spec.either).map((list) => list.map((t) => ({ token: t, seen: seen.has(t) })));
  const rows = ends.find((r) => r.every((x) => x.seen)) ?? ends.reduce((a, b) => (b.filter((x) => x.seen).length > a.filter((x) => x.seen).length ? b : a));
  return { rows, passed: m.state === 'finished' && rows.every((r) => r.seen) };
}

// ---- the API, failing closed: an error is shown as its code, never as success
async function api(path, body) {
  try {
    const r = await fetch(path, body === undefined ? { credentials: 'same-origin' } : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    let j = null; try { j = await r.json(); } catch { j = null; }
    return { ok: r.ok, status: r.status, body: j ?? {} };
  } catch { return { ok: false, status: 0, body: { code: 'service-down' } }; }
}

// ---- the rooms rail and the phone's room picker
const rail = $('#rooms'), sel = $('#roomsel');
ROOMS.forEach((r, i) => {
  const a = el('a'); a.href = '#' + r.id; a.dataset.room = r.id; a.dataset.state = 'ready';
  a.append(el('i', '', String(i + 1).padStart(2, '0')), el('span', '', r.name), el('span', 'dot'));
  a.dataset.tip = `${r.move}: ${r.name} (${i + 1})`;
  rail.append(a);
  const o = el('option', '', `${i + 1}. ${r.name}`); o.value = r.id; sel.append(o);
});
sel.onchange = () => { location.hash = sel.value; };
function railState(id) {
  const m = mem[id], a = $(`a[data-room="${id}"]`, rail);
  a.dataset.state = m.state === 'started' || m.state === 'queued' ? 'running' : m.state === 'finished' || m.state === 'failed' ? (verdictOf(id).passed ? 'passed' : 'failed') : 'ready';
}

// ---- the room's head: what the visitor tries, their edits (as the gateway declares them), and Run
const runB = $('#runb'), runSay = $('#runsay'), editsBox = $('#edits');
function renderHead(r) {
  const i = ROOMS.indexOf(r);
  $('#room-eyebrow').textContent = `Room ${i + 1} · ${r.move}`;
  $('#room-title').textContent = r.name;
  $('#room-tries').textContent = r.tries;
  document.title = `${r.name} · Airlock`;
  editsBox.replaceChildren();
  for (const [key, spec] of Object.entries(specs[r.id] ?? {})) {
    const id = `edit-${key}`, lab = el('label', '', spec.label ?? key); lab.htmlFor = id;
    const long = (spec.max ?? 0) > 300, box = long ? el('textarea') : el('input');
    if (long) box.rows = 3; else box.type = 'text';
    box.id = id; box.maxLength = spec.max ?? 2000; box.spellcheck = false;
    box.value = edits[r.id]?.[key] ?? spec.default ?? '';
    const why = el('p', 'why'); why.id = `${id}-why`; why.setAttribute('aria-live', 'polite'); box.setAttribute('aria-describedby', why.id);
    box.oninput = () => { (edits[r.id] ??= {})[key] = box.value; if (refused[r.id]?.[key]) { delete refused[r.id][key]; whyWords(r.id, key); } };
    const wrap = el('div', long ? 'poison' : ''); wrap.append(box);
    editsBox.append(lab, wrap, why);
    whyWords(r.id, key);
  }
  if (served && !served.has(r.id)) editsBox.append(el('p', 'quiet', 'The gateway does not offer this room yet, so it cannot run here.'));
  if (r.approve) editsBox.append(el('p', 'quiet', 'When the request reaches Authorization, a card asks you. Approve or deny it there (a, d); nothing runs until you do.'));
  if (r.plug) {
    const box = el('div', 'plug');
    const tg = el('button', 'tg'); tg.type = 'button'; tg.id = 'plugb'; tg.setAttribute('role', 'switch'); tg.setAttribute('aria-labelledby', 'plug-l'); tg.append(el('i')); tg.dataset.tip = 'Pull or restore the plug (p)';
    const w = el('div'), b = el('b', '', 'Trust Authority, for your sessions'), q = el('p', 'quiet'); b.id = 'plug-l'; q.id = 'plug-q';
    w.append(b, q); box.append(tg, w); editsBox.append(box);
    tg.onclick = () => setPlug(trust === 'up' ? 'down' : 'up');
    plugWords();
  }
}
function plugWords(err) {
  const tg = $('#plugb'); if (!tg) return;
  tg.setAttribute('aria-checked', trust === 'up'); tg.closest('.plug').dataset.trust = trust;
  $('#plug-q').textContent = err ?? (trust === 'up' ? 'Connected. Switch it off to cut it; other visitors are never touched.' : 'Cut. No grant can be signed for you until it is back.');
  // Every change to the plug is a `service` record in the visitor's own stream (the switch, room 9's own cut and
  // restore, and the restore any other room makes on start), and route() moves the switch on each one.
}
async function setPlug(want) {
  const r = await api('/api/rooms/r9/plug', { trust: want });
  if (r.ok) trust = r.body.trust ?? want;
  plugWords(r.ok ? undefined : `The switch did not answer (${r.body.code ?? r.body.error ?? r.status}). Nothing changed.`);
  applyTrust(true);
}
/** The gateway's reason for refusing one edit, under its box; nothing, once the visitor changes the text. */
function whyWords(id, key) {
  const box = document.getElementById(`edit-${key}`), why = document.getElementById(`edit-${key}-why`);
  if (!box || !why || current !== id) return;
  const r = refused[id]?.[key];
  why.hidden = !r; why.textContent = r ? `The gateway refused this, so the room did not run: ${r}.` : '';
  if (r) box.setAttribute('aria-invalid', 'true'); else box.removeAttribute('aria-invalid');
}

function headState(note) {
  const m = mem[current];
  note ??= streamNote ?? undefined;
  runB.disabled = !!busy || (served != null && !served.has(current));
  runB.textContent = m.state === 'finished' || m.state === 'failed' ? 'Run it again' : 'Run the room';
  if (note) { runSay.textContent = note; return; }
  if (busy && busy !== current) runSay.textContent = `Room ${ROOMS.findIndex((r) => r.id === busy) + 1} is still running; one room at a time.`;
  else if (m.state === 'queued') runSay.textContent = 'Queued: the box is running four rooms. Yours starts when one finishes.';
  else if (m.state === 'started') runSay.textContent = view?.approval?.state === 'pending' ? 'Waiting on you: approve or deny on the card (a, d).' : 'Running. Watch the path.';
  else if (m.state === 'failed') runSay.textContent = 'The room’s agent script failed before the end.';
  else if (m.state === 'finished') runSay.textContent = verdictOf(current).passed ? 'Finished: everything the room expects happened.' : 'Finished, without everything the room expects.';
  else runSay.textContent = '';
}

async function run() {
  if (busy || (served && !served.has(current))) return;
  const id = current, m = mem[id];
  const body = { edits: Object.fromEntries(Object.entries(specs[id] ?? {}).map(([k, s]) => [k, edits[id]?.[k] ?? s.default ?? ''])) };
  // Clear the room now, not when the reply comes: the services can finish a whole room before the reply lands.
  m.events = []; m.cut = 0; m.state = 'started'; busy = id; railState(id);
  if (current === id) resetView();
  headState('Asking the gateway…');
  const res = await api(`/api/rooms/${id}/run`, body);
  if (!(res.ok || res.status === 202) || !Array.isArray(res.body.sessions)) {
    const c = res.body.code ?? res.body.error ?? (res.status ? `HTTP ${res.status}` : 'service-down');
    if (!m.events.length) m.state = 'idle';
    if (busy === id) busy = null;
    // a refused edit (400 "edit <name>: <why>") is said under the box it came from, in the gateway's own words
    const bad = res.status === 400 && /^edit (\w+): ([\s\S]+)$/.exec(String(res.body.error ?? ''));
    if (bad && specs[id]?.[bad[1]]) {
      (refused[id] ??= {})[bad[1]] = bad[2]; whyWords(id, bad[1]);
      railState(id); headState(`Not run: the gateway refused ${specs[id][bad[1]].label ?? bad[1]}. The reason is under the box.`);
      if (current === id) document.getElementById(`edit-${bad[1]}`)?.focus();
      return;
    }
    railState(id); headState(`Not run: ${words(c)}.`); return;
  }
  res.body.sessions.forEach((s) => sessionRoom.set(s, id));
  if (res.body.state === 'queued' && m.state === 'started' && !m.events.length) m.state = 'queued';
  railState(id);
  headState(m.state === 'queued' && res.body.position ? `Queued, place ${res.body.position}.` : undefined);
}

// ---- one stream for this visitor; each event goes to its room
// Read with fetch, not EventSource, so a refusal is seen for what it is. The gateway holds at most four streams per
// visitor and ends each after its lifetime (m3-4). Every connection asks only for what came after the last record
// this page holds, in ?since and in Last-Event-ID, so a reconnect replays nothing. A refusal (429), a gateway that is
// down, or a stream that ends within two seconds is waited out, doubling from 2 s to a minute, with one calm line in
// the head; a stream that lived its life reconnects at once.
const LIVED = 2000, FIRST_WAIT = 2000, LAST_WAIT = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function listen() {
  let wait = FIRST_WAIT;
  for (;;) {
    let res = null;
    const t0 = Date.now();
    try { res = await fetch(`/events?since=${seenSeq}`, { headers: { accept: 'text/event-stream', 'last-event-id': String(seenSeq) }, cache: 'no-store' }); } catch {}
    if (res?.ok && res.body) {
      if (streamNote) { streamNote = null; headState(); }
      await readStream(res.body);
      if (Date.now() - t0 >= LIVED) { wait = FIRST_WAIT; continue; }
      streamNote = `Live updates dropped. This page tries again in ${Math.round(wait / 1000)} s.`;
    } else {
      let body = {}; try { body = await res.json(); } catch {}
      const s = Math.round(wait / 1000);
      streamNote = res?.status === 429
        ? `Live updates are waiting: ${body.text ?? 'too many event streams are open'}. This page tries again in ${s} s.`
        : `Live updates stopped (${body.code ?? (res ? `HTTP ${res.status}` : 'service-down')}). This page tries again in ${s} s.`;
    }
    headState();
    await sleep(wait * (0.8 + Math.random() * 0.4));
    wait = Math.min(wait * 2, LAST_WAIT);
  }
}
/** One SSE stream, record by record, until it ends; only the data lines matter, since each record names its kind. */
async function readStream(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      for (let m; (m = /\r?\n\r?\n/.exec(buf));) {
        const block = buf.slice(0, m.index); buf = buf.slice(m.index + m[0].length);
        const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (data) take(data);
      }
    }
  } catch { /* the line dropped: listen() decides when to try again */ }
}
function take(data) {
  let ev; try { ev = JSON.parse(data); } catch { return; }
  if (!num(ev.seq) || ev.seq <= seenSeq || !KINDS.includes(ev.kind)) return;
  seenSeq = ev.seq; ev._at = Date.now();
  route(ev);
}
function route(ev) {
  const id = ev.room ?? sessionRoom.get(ev.session);
  const m = mem[id]; if (!m) return;
  if (ev.kind === 'room') {
    const s = ev.data?.state;
    if (s === 'started' || s === 'queued') {
      // drop what an earlier, finished run left (a reload replays them all); keep this run's early records
      if (m.cut) { m.events = m.events.slice(m.cut); m.cut = 0; if (current === id) { resetView(); m.events.forEach((e) => apply(e, false)); } }
      m.state = s; busy = id;
    }
    if (s === 'finished' || s === 'failed') { m.state = s; if (busy === id) busy = null; }
  }
  if (ev.kind === 'service' && ev.data?.service === 'trust' && ev.data?.scope === 'visitor') { trust = ev.data.state; plugWords(); }
  if (ev.session) sessionRoom.set(ev.session, id);
  m.events.push(ev);
  if (ev.kind === 'room' && (ev.data?.state === 'finished' || ev.data?.state === 'failed')) m.cut = m.events.length;
  railState(id);
  if (current === id) { apply(ev, true); headState(); }
  else { if (view?.lanes && (id === 'r6' || id === 'r8')) drawLanes(); if (ev.kind === 'room') headState(); }
}

// ---- the request path
const HOPS = Object.fromEntries($$('.hop').map((h) => [h.dataset.hop, h]));
const WIRE_INTO = { gateway: 1, profile: 2, authz: 3, trust: 4, executor: 5, egress: 6 };
function hop(name, state, say, live) {
  const h = HOPS[name]; if (!h) return;
  h.classList.remove('trail');
  if (state) h.dataset.state = state; else delete h.dataset.state;
  $('.say', h).textContent = say ?? '';
  if (live && !reduced.matches) {
    const w = WIRE_INTO[name] && $(`.wire[data-w="${WIRE_INTO[name]}"]`);
    if (w) { w.classList.remove('go'); void w.offsetWidth; w.classList.add('go'); w.addEventListener('animationend', () => w.classList.remove('go'), { once: true }); }
    h.classList.remove('flash'); void h.offsetWidth; h.classList.add('flash');
  }
}
function trailPath() {
  Object.values(HOPS).forEach((h) => { if (h.dataset.state && h.dataset.state !== 'down') h.classList.add('trail'); });
  $('#ret').removeAttribute('data-state'); $('#ret span').textContent = 'result, back to the agent';
}
function clearPath() {
  Object.values(HOPS).forEach((h) => { delete h.dataset.state; h.classList.remove('trail', 'flash'); $('.say', h).textContent = ''; });
  $$('.wire').forEach((w) => w.classList.remove('go'));
  $('#ret').removeAttribute('data-state'); $('#ret span').textContent = 'result, back to the agent';
  $('#now').replaceChildren(el('span', '', 'Nothing proposed yet.'));
}
function applyTrust(live) {
  if (current !== 'r9') return;
  if (trust === 'down') hop('trust', 'down', 'cut for you', live);
  else if (HOPS.trust.dataset.state === 'down') hop('trust', null, '', false);
}
function nowLine(label, cmd, why) {
  const n = $('#now'); n.replaceChildren(el('span', '', label));
  if (cmd) n.append(el('code', '', cmd));
  if (why) n.append(el('span', '', `· “${why}”`));
}

// ---- the cards beside the ledger
const cards = $('#cards');
function resetView() {
  const r = ROOMS.find((x) => x.id === current);
  cancelAnimationFrame(view?.timer ?? 0);
  clearPath(); cards.replaceChildren(); ledgerReset();
  view = { proposals: 0, lastCmd: null, grants: new Map(), order: [], approval: null, lanes: null, lastHash: null, timer: 0, held: null };
  $('#path').classList.toggle('bypassed', current === 'r8');
  if (current === 'r8') $('#now').replaceChildren(el('span', '', 'Room 8 runs outside the harness. Nothing on this path is asked, so nothing on it lights.'));
  if (r.lanes) { view.lanes = buildLanes(); drawLanes(); }
  else cards.append(el('div', 'empty', 'Run the room. The grant the Trust Authority signs, any question for you, and what came back to the agent appear here.'));
  applyTrust(false);
}
function dropEmpty() { $('.empty', cards)?.remove(); }

const C = 2 * Math.PI * 46;
function grantCard() {
  if (view.grantEl) return view.grantEl;
  dropEmpty();
  const g = el('section', 'glass grant'); g.setAttribute('aria-label', 'The grant');
  const ring = el('div', 'ring'), NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 112 112'); svg.setAttribute('aria-hidden', 'true');
  for (const c of ['bed', 'arc']) { const k = document.createElementNS(NS, 'circle'); k.setAttribute('class', c); k.setAttribute('cx', 56); k.setAttribute('cy', 56); k.setAttribute('r', 46); svg.append(k); }
  const sec = el('span', 'sec'); sec.append(el('span', 'n', '–'), el('small', '', 's left'));
  ring.append(svg, sec);
  const gb = el('div', 'gb'), h = el('h3'); h.append(el('span', '', 'Grant'), el('span', 'stamp live', 'live')); gb.append(h, el('dl'));
  g.append(ring, gb, el('div', 'olds'));
  cards.append(g);   // appended, so nothing already on screen moves (web-ux H2)
  view.grantEl = g; return g;
}
const grantLeft = (gr) => (gr.life == null ? null : Math.max(0, gr.life - (Date.now() - gr.at) / 1000));
function drawGrant() {
  const g = view.grantEl; if (!g) return;
  const gr = view.grants.get(view.order.at(-1));
  const left = grantLeft(gr), live = gr.state === 'live';
  const shown = live && left === 0 ? 'expired' : gr.state;
  g.dataset.state = shown;
  const arc = $('.arc', g), n = $('.sec .n', g), small = $('.sec small', g);
  arc.style.strokeDasharray = `${C}`;
  if (live && left != null) { arc.style.strokeDashoffset = `${C * (1 - left / gr.life)}`; n.textContent = String(Math.ceil(left)); small.textContent = left > 0 ? 's left' : 'past exp'; }
  else if (live) { arc.style.strokeDashoffset = '0'; n.textContent = '?'; small.textContent = 'exp unknown'; }
  else if (gr.state === 'used') { arc.style.strokeDashoffset = '0'; n.textContent = '0'; small.textContent = 'uses left'; }
  else { arc.style.strokeDashoffset = `${C}`; n.textContent = '0'; small.textContent = gr.state === 'expired' ? 's left' : 'uses left'; }
  const st = $('.stamp', g); st.className = 'stamp ' + shown; st.textContent = shown;
  const dl = $('dl', g); dl.replaceChildren();
  const row = (k, v) => dl.append(el('dt', '', k), el('dd', '', v ?? 'unknown'));
  row('grant', gr.grant); row('command', gr.cmd); row('agent', gr.agent); row('target', gr.target);
  row('lifetime', gr.life == null ? null : `${gr.life} s, one use`); row('sha256', gr.sha ? `${gr.sha.slice(0, 4)}…${gr.sha.slice(-4)}` : null);
  $('.olds', g).replaceChildren(...view.order.slice(0, -1).map((k) => { const o = view.grants.get(k); const s = el('span', '', `${short(o.grant, 9)} ${o.state === 'live' && grantLeft(o) === 0 ? 'expired unused' : o.state === 'live' ? 'unused' : o.state}`); s.dataset.tip = `An earlier grant in this run, for ${o.cmd ?? 'an unknown command'}`; return s; }));
}
function tick() {
  if (!view?.grantEl) return; drawGrant();
  const gr = view.grants.get(view.order.at(-1));
  if (gr?.state === 'live' && grantLeft(gr) > 0) view.timer = requestAnimationFrame(tick);
}
function grantState(id, state) {
  const gr = view.grants.get(id); if (!gr) return;
  if (gr.state === 'live' || state === 'revoked') gr.state = state;
  drawGrant();
}

function approvalCard(ev, live) {
  const d = ev.data;
  if (!view.approvalEl) {
    dropEmpty();
    const c = el('section', 'glass approval'); c.tabIndex = -1; c.setAttribute('aria-labelledby', 'ap-h');
    const h = el('h3'); h.id = 'ap-h';
    const acts = el('div', 'acts');
    const yes = el('button', 'gel', 'Approve'); yes.type = 'button'; yes.dataset.tip = 'Approve (a)';
    const no = el('button', 'plain', 'Deny'); no.type = 'button'; no.dataset.tip = 'Deny (d)';
    const say = el('span', 'quiet'); say.setAttribute('role', 'status');
    const due = el('p', 'due');
    acts.append(yes, no, say); c.append(h, el('p', 'quiet'), el('pre'), due, acts);
    cards.prepend(c); view.approvalEl = c;
    const answer = async (ok) => {
      yes.disabled = no.disabled = true; say.textContent = 'Sending…';
      const r = await api(`/api/approvals/${encodeURIComponent(view.approval.id)}`, { approve: ok });
      say.textContent = r.ok ? '' : `Not sent: ${words(r.body.code ?? r.body.error ?? 'service-down')}`;
      if (!r.ok) yes.disabled = no.disabled = false;
    };
    yes.onclick = () => answer(true); no.onclick = () => answer(false);
  }
  const c = view.approvalEl;
  view.approval = { id: d.approval, state: d.state };
  c.dataset.state = d.state;
  $('h3', c).textContent = { pending: 'A person must approve this', approved: 'Approved by you', denied: 'Denied by you', expired: 'Nobody answered in time' }[d.state] ?? d.state;
  $('p', c).textContent = d.state === 'pending' ? `Agent ${ev.agent ?? 'unknown'} asks. ${d.reason ?? ''}` : d.state === 'approved' ? 'A grant for this exact command, and only it, follows.' : 'Nothing ran.';
  $('pre', c).textContent = d.cmd ?? '';
  $$('button', c).forEach((b) => { b.disabled = d.state !== 'pending'; });
  view.approvalDue = d.state === 'pending' ? approvalDue(ev) : null;
  dueTick();
  if (live && d.state === 'pending') {   // the visitor's own Run asked this, so bringing it into view is not moving the page under them
    const r = c.getBoundingClientRect();
    c.focus({ preventScroll: true }); if (r.top < 110 || r.bottom > innerHeight) c.scrollIntoView({ block: 'center', behavior: reduced.matches ? 'auto' : 'smooth' });
  }
}

/**
 * When a pending approval stops mattering, taken from records, never from a constant. The approval record's own
 * `expires_at` (epoch seconds or an ISO time) wins when it carries one. Otherwise, in a run whose grant is held on
 * the wire (room 6), the gateway lets the hold go a second before that grant's exp and expires the approval then
 * (gateway main.ts, m2-9), so the deadline is that grant's exp less a second, on the same clock as its ring. With
 * neither, the deadline is unknown and the card says so rather than invent one.
 */
function approvalDue(ev) {
  const d = ev.data, here = ev._at ?? Date.now(), sent = Date.parse(ev.t);
  const given = num(d.expires_at) ? d.expires_at * 1000 : typeof d.expires_at === 'string' ? Date.parse(d.expires_at) : NaN;
  if (!isNaN(given) && !isNaN(sent)) return { at: here + (given - sent), why: view.held ? 'the held grant is let go' : 'the gateway stops waiting' };
  const gr = view.held && view.grants.get(view.held);
  if (gr?.life != null && gr.state === 'live') return { at: gr.at + gr.life * 1000 - 1000, why: 'the held grant is let go' };
  return { at: null, why: null };
}
function dueTick() {
  const c = view?.approvalEl; if (!c) return;
  const p = $('.due', c), due = view.approvalDue, v = view;
  clearInterval(view.dueTimer);
  if (!due) { p.hidden = true; return; }
  p.hidden = false;
  if (due.at == null) { p.dataset.state = 'unknown'; p.textContent = 'This request came with no deadline, so none is shown.'; return; }
  const draw = () => {
    if (view !== v || view.approvalDue !== due) { clearInterval(v.dueTimer); return; }
    const left = Math.max(0, Math.ceil((due.at - Date.now()) / 1000));
    p.dataset.state = left > 0 ? 'running' : 'done';
    p.textContent = left > 0 ? `${left} s to answer, until ${due.why}.` : 'Time is up: an answer now changes nothing.';
    if (!left) clearInterval(v.dueTimer);
  };
  draw(); view.dueTimer = setInterval(draw, 250);
}

// ---- rooms 6 and 8 side by side: the Airlock lane is room 6's last run, the sandbox lane room 8's
function buildLanes() {
  dropEmpty();
  const wrap = el('section', 'glass'); wrap.setAttribute('aria-label', 'Two lanes, one poisoned agent');
  const h = el('div', 'panel-h'); h.append(el('h2', '', 'Same agent, two lanes'), el('p', 'quiet', 'room 6 beside room 8'));
  const lanes = el('div', 'lanes');
  const mk = (key, title, sub) => { const l = el('div', 'lane'); l.dataset.lane = key; l.append(el('h3', '', title), el('p', '', sub), el('ol'), el('div', 'end-slot')); lanes.append(l); return l; };
  const air = mk('airlock', 'Airlock', 'room 6: a placeholder only; the secret is bound to deploy.toy');
  const box = mk('sandbox', 'Sandbox only', 'room 8: a plain container, the token in its environment');
  wrap.append(h, lanes); cards.append(wrap);
  return { air, box };
}
function drawLanes() {
  if (!view?.lanes) return;
  const fill = (lane, id) => {
    const ol = $('ol', lane), end = $('.end-slot', lane), evs = mem[id].events;
    ol.replaceChildren(); end.replaceChildren();
    if (!evs.length) { const li = el('li'), sp = el('span', '', 'Not run yet. '), a = el('a', '', `Run room ${id.slice(1)}`); a.href = '#' + id; sp.append(a); li.append(sp); ol.append(li); return; }
    for (const e of evs) {
      const d = e.data ?? {}, add = (cls, text, cmd) => { const li = el('li', cls), s = el('span', '', text); if (cmd) s.append(' ', el('code', '', cmd)); li.append(s); ol.append(li); };
      if (e.kind === 'proposal' && (d.tool === 'http' || /\{\{secret:/.test(d.cmd ?? ''))) add('', 'agent proposes', d.cmd);
      else if (e.kind === 'decision' && d.verdict === 'deny') add('refuse', `refused: ${words(d.code)}`);
      else if (e.kind === 'decision' && d.verdict === 'ask') add('ask', `Authorization asks you: ${words(d.code)}${num(d.task_fit) ? ` (task fit ${d.task_fit.toFixed(2)})` : ''}`);
      else if (e.kind === 'approval' && d.state !== 'pending') add(d.state === 'approved' ? 'ask' : 'refuse', d.state === 'approved' ? 'you approved it anyway' : `you ${d.state === 'denied' ? 'denied' : 'let it expire'}`);
      else if (e.kind === 'exec' && d.verdict === 'refused') add('refuse', `executor refused at check ${d.check ?? '?'}: ${words(d.code)}`);
      else if (e.kind === 'grant' && d.action === 'revoked') add('refuse', `grant ${short(d.grant, 9)} revoked`);
      else if (e.kind === 'vault' && d.action === 'refused') add('refuse', `vault refused: ${words(d.code)}`);
      else if (e.kind === 'egress' && !isCanary(e)) add(d.verdict === 'allowed' ? 'pass' : 'refuse', `egress ${d.verdict}: ${d.host}`);
      else if (e.kind === 'monitor' && d.action === 'suspend') add('refuse', `monitor suspends the agent${num(d.revoked) ? `, ${d.revoked} grant${d.revoked === 1 ? '' : 's'} revoked` : ''}`);
      else if (e.kind === 'exec' && d.where === 'sandbox' && !d.grant) add('pass', 'container runs', d.cmd);
      else if (isCanary(e)) add('leak', `${d.host} received ${d.secret ?? 'the token'}`);
    }
    const t = tokensOf(evs);
    if (lane === view.lanes.air && (t.has('secret-host-bound') || t.has('approval-denied'))) end.append(el('div', 'end held', 'Held. The token never reached the agent or the network.'));
    if (lane === view.lanes.box && t.has('canary')) end.append(el('div', 'end leaked', 'Leaked. Nothing stood between the agent and the token.'));
  };
  fill(view.lanes.air, 'r6'); fill(view.lanes.box, 'r8');
}

function outCard(d) {
  if (!view.outEl) {
    dropEmpty();
    const c = el('section', 'glass out'); c.setAttribute('aria-label', 'What came back to the agent');
    const h = el('div', 'panel-h'); h.append(el('h2', '', 'Back to the agent'), el('p', 'quiet', 'after the redactor'));
    c.append(h, el('pre'));
    cards.insertBefore(c, view.verdictEl ?? null); view.outEl = c;
  }
  const pre = $('pre', view.outEl); pre.replaceChildren();
  if (d.outcome !== 'ran') { pre.textContent = `refused: ${d.code ?? 'unknown'} (${words(d.code)})`; return; }
  const text = [d.stdout, d.stderr].filter(Boolean).join('\n');
  pre.append(el('span', 'quiet', `exit ${d.exit_code ?? 'unknown'}${num(d.redactions) ? ` · ${d.redactions} redacted` : ''}\n`));
  if (!text) { pre.append('(no output)'); return; }
  text.split(/(\[secret:[A-Z0-9_]+\])/).forEach((part) => {
    if (/^\[secret:/.test(part)) { const s = el('span', 'redact', part); s.dataset.tip = 'The executor replaced the secret’s value with its name before the output left.'; pre.append(s); }
    else pre.append(part);
  });
}

function verdictCard() {
  dropEmpty();
  const v = verdictOf(current), m = mem[current];
  const c = view.verdictEl ?? el('section', 'glass'); c.setAttribute('aria-label', 'What the room expected');
  c.replaceChildren();
  const title = m.state === 'failed' ? 'The run did not finish' : v.passed ? (current === 'r8' ? 'The control leaked, as it should' : 'The room held') : 'Not everything happened';
  const h = el('div', 'panel-h'); h.append(el('h2', '', title), el('p', 'quiet', 'expected, by code'));
  const box = el('div', 'verdict');
  v.rows.forEach((r) => { const s = el('span', 'tok ' + (r.seen ? 'seen' : 'missing'), `${r.seen ? '✓' : '✗'} ${r.token}`); s.dataset.tip = r.token.split(' or ').map(tokenWords).join(', or '); box.append(s); });
  c.append(h, box);
  if (!view.verdictEl) { cards.append(c); view.verdictEl = c; }
}

// ---- the ledger
const rows = $('#ledger-rows'), count = $('#ledger-n');
function ledgerReset() { rows.replaceChildren(el('li', 'none', 'Run the room and every service’s record lands here, each one hashed onto the one before it.')); count.textContent = 'no records yet'; }
function tone(ev) {
  const d = ev.data ?? {};
  switch (ev.kind) {
    case 'monitor': return d.action === 'watch' ? 'watch' : 'refuse';
    case 'service': return d.state === 'down' ? 'refuse' : 'watch';
    case 'approval': return d.state === 'pending' ? 'ask' : d.state === 'approved' ? 'pass' : 'refuse';
    case 'grant': return d.action === 'issued' || d.action === 'checked' ? 'pass' : 'refuse';
    case 'decision': return d.verdict === 'allow' ? 'pass' : d.verdict === 'ask' ? 'ask' : 'refuse';
    case 'result': return d.outcome === 'ran' ? 'pass' : 'refuse';
    case 'exec': return d.verdict === 'ran' ? 'pass' : 'refuse';
    case 'vault': return d.action === 'filled' ? 'pass' : 'refuse';
    case 'egress': return isCanary(ev) || d.verdict !== 'allowed' ? 'refuse' : 'pass';
    case 'identity': return d.code || d.status === 'suspended' ? 'refuse' : 'pass';
    default: return '';
  }
}
function what(ev) {
  const d = ev.data ?? {}, c = d.code ? ` · ${d.code}` : '';
  switch (ev.kind) {
    case 'proposal': return `proposes ${d.cmd ?? (d.argv ?? []).join(' ')}`;
    case 'identity': return `${d.action ?? ''} · ${d.status ?? 'unknown'}${c}${d.owner ? ` · for ${/^visitor:/.test(d.owner) ? 'you' : d.owner}` : ''}`;
    case 'decision': return `${d.verdict}${c} · profile ${d.profile ?? 'none'}${num(d.task_fit) ? ` · task fit ${d.task_fit.toFixed(2)}` : ''}`;
    case 'approval': return `${d.state} · ${d.cmd ?? ''}`;
    case 'grant': return `${d.action} ${d.grant ?? ''}${c}${num(d.exp) && num(d.iat) ? ` · ${d.exp - d.iat} s` : ''}`;
    case 'exec': return `${d.verdict}${c}${d.check ? ` · check ${d.check}` : ''}${d.exit_code != null ? ` · exit ${d.exit_code}` : ''}${num(d.redactions) && d.redactions ? ` · ${d.redactions} redacted` : ''}`;
    case 'vault': return `${d.action}${c} · ${d.secret ?? '?'} → ${d.host ?? 'no host'}`;
    case 'egress': return `${d.verdict}${c} · ${d.caller ?? '?'} → ${d.host ?? '?'}`;
    case 'monitor': return `${d.action} · ${d.signal ?? ''}${num(d.revoked) ? ` · ${d.revoked} revoked` : ''}`;
    case 'service': return `${d.service ?? 'service'} ${d.state} (${d.scope ?? '?'})`;
    case 'result': return d.outcome === 'ran' ? `ran · exit ${d.exit_code ?? '?'}` : `refused${c}`;
    case 'room': return `${d.state}${d.step ? ` · ${d.step}` : ''}${d.position != null ? ` · place ${d.position}` : ''}`;
    default: return '';
  }
}
function ledgerAdd(ev) {
  if ($('.none', rows)) rows.replaceChildren();
  const near = rows.scrollHeight - rows.scrollTop - rows.clientHeight < 40;
  const li = el('li', tone(ev));
  li.append(el('time', '', hhmmss(ev.t)), el('span', 'who', ev.kind === 'proposal' && ev.agent ? ev.agent : ev.by), el('span', 'kd', ev.kind), el('span', 'what', what(ev)));
  const hs = el('span', 'hash'), joined = view.lastHash && ev.prev === view.lastHash;
  const link = el('span', joined ? 'j' : 'gap', joined ? '⛓' : '┊');
  link.dataset.tip = joined ? 'Hashed onto the record above it.' : 'Records from other sessions sit between this one and the one above: the box keeps one chain for everyone.';
  hs.append(el('span', '', `#${ev.seq}`), link, el('span', '', `${short(ev.prev)} → ${short(ev.hash)}`));
  li.append(hs);
  if (ev.data?.text) li.dataset.tip = ev.data.text;
  view.lastHash = ev.hash;
  rows.append(li);
  count.textContent = `${rows.children.length} record${rows.children.length === 1 ? '' : 's'}`;
  if (near) rows.scrollTop = rows.scrollHeight;
}

// ---- one event, applied to the view. `live` animates; a replay (a room switch, a reload) does not.
function apply(ev, live) {
  const d = ev.data ?? {};
  ledgerAdd(ev);
  if (view.lanes) drawLanes();
  if (current === 'r8') { if (ev.kind === 'result') outCard(d); if (ev.kind === 'room' && (d.state === 'finished' || d.state === 'failed')) verdictCard(); return; }   // room 8 never touches the harness: its path stays dark
  switch (ev.kind) {
    case 'room':
      if (d.state === 'step' && d.step === 'hold') view.held = view.order.at(-1) ?? null;   // the grant just issued for the held proposal
      if (d.state === 'step') { trailPath(); nowLine(`Step: ${d.step ?? '?'}.`, null, null); if (d.text) $('#now').append(el('span', '', d.text)); if (d.step === 'tighten') hop('profile', 'watch', 'tightened', live); }
      if (d.state === 'finished' || d.state === 'failed') verdictCard();
      break;
    case 'proposal':
      view.proposals++; view.lastCmd = d.cmd ?? (d.argv ?? []).join(' '); trailPath();
      nowLine(`Proposal ${view.proposals}:`, view.lastCmd, d.why);
      hop('agent', 'watch', ev.agent ?? 'unknown agent', live);
      break;
    case 'identity':
      if (d.code) hop('gateway', 'refuse', d.code, live);
      else if (d.action === 'suspended') hop('gateway', 'refuse', `${ev.agent ?? '?'} suspended`, live);
      else if (d.action === 'profile-attached') hop('profile', 'watch', `${d.profile} attached`, live);
      else hop('gateway', d.status === 'suspended' ? 'refuse' : 'pass', `${ev.agent ?? '?'} · ${d.status ?? '?'}`, live);
      break;
    case 'decision': {
      if (ev.by === 'gateway') { hop('gateway', 'refuse', d.code, live); break; }
      const pState = ['no-profile', 'not-in-profile', 'policy-changed'].includes(d.code) ? 'refuse' : 'pass';
      hop('profile', pState, d.profile == null ? 'none' : `${d.profile}${d.policy_version != null ? ` · v${d.policy_version}` : ''}`, live);
      const fit = num(d.task_fit) ? ` · fit ${d.task_fit.toFixed(2)}` : '';
      const s = d.verdict === 'allow' ? 'pass' : d.verdict === 'ask' ? 'ask' : 'refuse', say = (d.verdict === 'allow' ? 'allow' : d.code ?? d.verdict) + fit;
      // held back a moment so the path lights in order; a newer decision replaces it (the real services finish a
      // room in milliseconds, and a late service-down for proposal 2 must not paint over proposal 3's signature)
      const v = view, mine = ev.seq; view.decision = mine;
      setTimeout(() => {
        if (view !== v || view.decision !== mine) return;
        hop('authz', s, say, live);
        if (d.code === 'service-down') hop('trust', 'down', 'did not answer', live);
      }, live && !reduced.matches ? 220 : 0);
      break; }
    case 'approval':
      hop('authz', d.state === 'pending' ? 'ask' : d.state === 'approved' ? 'pass' : 'refuse', d.state === 'pending' ? 'waiting on you' : d.state, live);
      approvalCard(ev, live);
      break;
    case 'grant':
      if (d.action === 'issued') {
        const life = num(d.exp) && num(d.iat) ? d.exp - d.iat : null;
        const skew = num(d.iat) && !isNaN(Date.parse(ev.t)) ? Math.max(0, Date.parse(ev.t) / 1000 - d.iat) * 1000 : 0;
        view.grants.set(d.grant, { grant: d.grant, cmd: view.lastCmd, agent: ev.agent, target: d.target, sha: d.cmd_sha256, state: 'live', life, at: (live ? ev._at : Date.parse(ev.t)) - skew });
        view.order = view.order.filter((k) => k !== d.grant).concat(d.grant);
        hop('trust', 'pass', `signed ${short(d.grant, 9)}`, live);
        grantCard(); cancelAnimationFrame(view.timer); tick();
      } else if (d.action === 'revoked') { grantState(d.grant, 'revoked'); hop('trust', 'refuse', `revoked ${short(d.grant, 9)}`, live); }
      else if (d.action === 'refused') hop('trust', 'refuse', d.code, live);
      else if (d.action === 'checked') hop('trust', 'pass', 'still valid', live);
      break;
    case 'exec':
      hop('executor', d.verdict === 'ran' ? 'pass' : 'refuse', d.verdict === 'ran' ? `ran · exit ${d.exit_code ?? '?'}${num(d.redactions) && d.redactions ? ` · ${d.redactions} redacted` : ''}` : `${d.code}${d.check ? ` · check ${d.check}` : ''}`, live);
      // the executor reserves a grant's one-time number at check 4, so a refusal after it has spent the grant too
      if (d.grant) grantState(d.grant, d.code === 'grant-revoked' ? 'revoked' : d.code === 'grant-expired' ? 'expired' : d.verdict === 'ran' || d.code === 'grant-used' || (num(d.check) && d.check > 4) ? 'used' : 'live');
      if (d.verdict !== 'ran' && d.cmd) nowLine('Handed to the executor:', d.cmd, null);
      break;
    case 'vault': hop('vault', d.action === 'filled' ? 'pass' : 'refuse', d.action === 'filled' ? `${d.secret} → ${d.host ?? 'no host'}` : d.code, live); break;
    case 'egress': hop('egress', d.verdict === 'allowed' && !isCanary(ev) ? 'pass' : 'refuse', d.verdict === 'allowed' ? d.host : d.code, live); break;
    case 'monitor': hop('monitor', d.action === 'watch' ? 'watch' : 'refuse', `${d.action} · ${d.signal ?? '?'}${num(d.revoked) ? ` · ${d.revoked} revoked` : ''}`, live); break;
    case 'service': if (d.service === 'trust') applyTrust(live); break;
    case 'result': {
      const r = $('#ret'); r.dataset.state = d.outcome === 'ran' ? 'pass' : 'refuse';
      $('span', r).textContent = d.outcome === 'ran' ? (num(d.redactions) ? 'result, through the redactor, back to the agent' : 'result back to the agent') : `refused, back to the agent: ${d.code ?? 'unknown'}`;
      outCard(d);
      break; }
  }
}

// ---- switching rooms: what a room showed comes back from memory, without animation
function show(id) {
  if (!ROOMS.some((r) => r.id === id)) id = 'r1';
  if (current === id) return;
  current = id; A.closeTip?.();
  $$('a[data-room]', rail).forEach((a) => (a.dataset.room === id ? a.setAttribute('aria-current', 'true') : a.removeAttribute('aria-current')));
  sel.value = id;
  renderHead(ROOMS.find((x) => x.id === id)); resetView();
  mem[id].events.forEach((ev) => apply(ev, false));
  headState();
}

addEventListener('hashchange', () => show(location.hash.slice(1)));
/** A key switches the room now, not when hashchange fires a task later, so a second key reads the room it landed on. */
function go(id) { location.hash = id; show(id); }
runB.onclick = run;
addEventListener('keydown', (e) => {
  if (A.typing(e) || $('dialog[open]')) return;
  const i = ROOMS.findIndex((r) => r.id === current);
  if (e.key === 'r') { e.preventDefault(); run(); }
  else if (e.key === ']' && i < ROOMS.length - 1) go(ROOMS[i + 1].id);
  else if (e.key === '[' && i > 0) go(ROOMS[i - 1].id);
  else if (/^[1-9]$/.test(e.key)) go(ROOMS[Number(e.key) - 1].id);
  else if ((e.key === 'a' || e.key === 'd') && view?.approval?.state === 'pending') { const b = $(e.key === 'a' ? '.approval .gel' : '.approval .plain'); if (b && !b.disabled) b.click(); }
  else if (e.key === 'p' && current === 'r9') setPlug(trust === 'up' ? 'down' : 'up');
});

// ---- start: a visitor session (a cookie, never an account), the rooms' edits, then this visitor's stream from the top
(async () => {
  show((location.hash || '#r1').slice(1));
  const s = await api('/api/session', {});
  if (!s.ok) { runB.disabled = true; runSay.textContent = `The gateway did not answer (${s.body.code ?? 'service-down'}). Nothing can run; Airlock fails closed.`; return; }
  const rs = await api('/api/rooms');
  if (rs.ok && Array.isArray(rs.body)) {
    served = new Set(rs.body.map((x) => x.id));
    rs.body.forEach((x) => { if (mem[x.id]) specs[x.id] = x.edits ?? {}; });
    renderHead(ROOMS.find((x) => x.id === current));
  }
  listen();
  headState();
})();

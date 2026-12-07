// The stage, tested headless against the mock gateway: every room runs to the end and shows what rooms/README.md
// says it must, no page scrolls sideways at a phone's width or a laptop's, text is readable in light and dark, the
// keyboard works, public/ is built from pages/, and the server fails closed when the gateway is not there.
// Headless only: no window ever opens on anyone's desktop. No model is called; the mock replays recordings.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PAGES, page as build } from '../pages/build.mjs';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOMS = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'];
const kids = [];
let run, base, browser;

const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
function start(file, env) {
  const k = spawn(process.execPath, [join(WEB, file)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = ''; k.stderr.on('data', (d) => { err += d; }); k.err = () => err;
  kids.push(k); return k;
}
async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) { try { if (await fn()) return; } catch {} if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 50)); }
}
async function serve(runDir) {
  const port = await freePort();
  start('server.ts', { PORT: String(port), AIRLOCK_RUN: runDir });
  const url = `http://127.0.0.1:${port}`;
  await until(async () => (await fetch(url + '/healthz')).ok, 8000, 'the web server');
  return url;
}

before(async () => {
  run = mkdtempSync(join(tmpdir(), 'airlock-web-'));
  start('dev/mock.mjs', { AIRLOCK_RUN: run, MOCK_SPEED: '8', MOCK_GRANT_S: '2' });
  await until(() => existsSync(join(run, 'visitor.sock')), 8000, 'the mock gateway');
  base = await serve(run);
  browser = await chromium.launch();   // headless
});
after(async () => {
  await browser?.close();
  for (const k of kids) k.kill('SIGTERM');
  rmSync(run, { recursive: true, force: true });
});

async function stage(width = 1280, mode = 'dark') {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((m) => localStorage.setItem('airlock-look', JSON.stringify({ theme: 'deep-quiet', mode: m, wall: 'flow' })), mode);
  const p = await ctx.newPage(); p.errors = [];
  p.on('pageerror', (e) => p.errors.push(e.message));
  return p;
}
const railState = (p, id) => p.getAttribute(`#rooms a[data-room="${id}"]`, 'data-state');

test('every room runs to the end and shows every code its room must show', { timeout: 180000 }, async () => {
  const p = await stage();
  await p.goto(base + '/stage/#r1');
  await p.waitForSelector('#runb:not([disabled])');
  for (const id of ROOMS) {
    await p.evaluate((h) => { location.hash = h; }, id);
    await p.waitForSelector(`#rooms a[data-room="${id}"][aria-current="true"]`);
    if (id === 'r9') { await p.click('#plugb'); await p.waitForSelector('#plugb[aria-checked="false"]'); }
    await p.click('#runb');
    if (id === 'r4' || id === 'r6') { await p.waitForSelector('.approval .gel:not([disabled])', { timeout: 15000 }); await p.click('.approval .gel'); }
    await until(async () => ['passed', 'failed'].includes(await railState(p, id)), 30000, `room ${id} to finish`);
    const missing = await p.$$eval('.verdict .tok.missing', (xs) => xs.map((x) => x.textContent));
    assert.equal(await railState(p, id), 'passed', `room ${id} did not show: ${missing.join(', ')}`);
    if (id === 'r9') { await p.click('#plugb'); await p.waitForSelector('#plugb[aria-checked="true"]'); }
  }
  // the grant card's ring ran down on a real deadline and the expired grant says so
  await p.evaluate(() => { location.hash = 'r3'; });
  await p.waitForSelector('.grant[data-state="expired"]');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

test('no page scrolls sideways at 390 or 1280 pixels, in light or dark', { timeout: 60000 }, async () => {
  for (const width of [390, 1280]) for (const mode of ['dark', 'light']) {
    const p = await stage(width, mode);
    for (const path of ['/', '/stage/#r6', '/how/', '/nowhere']) {
      await p.goto(base + path); await p.waitForTimeout(150);
      const [sw, cw] = await p.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      assert.ok(sw <= cw, `${path} at ${width} px (${mode}) is ${sw} px wide in a ${cw} px window`);
    }
    await p.context().close();
  }
});

test('text is readable in light and dark (axe colour-contrast, WCAG AA)', { timeout: 90000 }, async () => {
  const AXE = readFileSync(join(WEB, 'node_modules/axe-core/axe.min.js'), 'utf8');
  const bad = [];
  for (const mode of ['dark', 'light']) {
    // CSP is bypassed only in this test's browser, to load axe; the site's policy is untouched
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', bypassCSP: true });
    await ctx.addInitScript((m) => localStorage.setItem('airlock-look', JSON.stringify({ theme: 'deep-quiet', mode: m, wall: 'flow' })), mode);
    const p = await ctx.newPage();
    for (const path of ['/', '/stage/#r3', '/how/']) {
      await p.goto(base + path); await p.waitForTimeout(250);
      await p.addScriptTag({ content: AXE });
      const v = await p.evaluate(async () => (await window.axe.run(document, { runOnly: ['color-contrast'] })).violations.flatMap((x) => x.nodes.map((n) => `${n.target.join(' ')}: ${n.any[0]?.message ?? ''}`)));
      bad.push(...v.map((x) => `${mode} ${path} ${x}`));
    }
    await ctx.close();
  }
  assert.deepEqual(bad, []);
});

test('the keyboard drives the stage without a mouse', { timeout: 60000 }, async () => {
  const p = await stage();
  await p.goto(base + '/stage/#r1');
  await p.waitForSelector('#runb:not([disabled])');
  const hash = () => p.evaluate(() => location.hash);
  await p.keyboard.press('3'); await until(async () => (await hash()) === '#r3', 2000, 'key 3');
  await p.keyboard.press(']'); await until(async () => (await hash()) === '#r4', 2000, 'key ]');
  await p.keyboard.press('['); await until(async () => (await hash()) === '#r3', 2000, 'key [');
  // single keys rest while the visitor types in an edit box
  await p.focus('#edit-swap'); await p.keyboard.press('5');
  assert.equal(await hash(), '#r3');
  await p.evaluate(() => document.activeElement.blur());
  // ? opens the keys sheet with focus inside it, and Esc gives focus back
  await p.focus('#keysb');
  await p.keyboard.press('?');
  await p.waitForSelector('#keys[open]');
  assert.ok(await p.evaluate(() => document.getElementById('keys').contains(document.activeElement)));
  await p.keyboard.press('Escape');
  await until(() => p.evaluate(() => !document.getElementById('keys').open), 2000, 'Esc to close the keys sheet');
  assert.equal(await p.evaluate(() => document.activeElement?.id), 'keysb');
  // r runs the room; room 4's card answers to a
  await p.keyboard.press('1'); await until(async () => (await hash()) === '#r1', 2000, 'key 1');
  await p.keyboard.press('r');
  await until(async () => (await railState(p, 'r1')) === 'passed', 20000, 'room 1 run by key');
  await p.keyboard.press('4'); await p.keyboard.press('r');
  await p.waitForSelector('.approval .gel:not([disabled])', { timeout: 15000 });
  await p.keyboard.press('a');
  await until(async () => (await railState(p, 'r4')) === 'passed', 20000, 'room 4 approved by key');
  assert.deepEqual(p.errors, []);
  await p.context().close();
});

test('a room that finishes before the run request returns still shows, whole', { timeout: 60000 }, async () => {
  // the real services finish a room in milliseconds, often before POST /run answers; the mock at speed 100000 does too
  const fast = mkdtempSync(join(tmpdir(), 'airlock-web-fast-'));
  try {
    start('dev/mock.mjs', { AIRLOCK_RUN: fast, MOCK_SPEED: '100000', MOCK_GRANT_S: '1' });
    await until(() => existsSync(join(fast, 'visitor.sock')), 8000, 'the fast mock');
    const url = await serve(fast), p = await stage();
    await p.goto(url + '/stage/#r1'); await p.waitForSelector('#runb:not([disabled])');
    for (const id of ['r1', 'r2', 'r7']) {
      await p.evaluate((h) => { location.hash = h; }, id);
      await p.waitForSelector(`#rooms a[data-room="${id}"][aria-current="true"]`);
      await p.click('#runb');
      await until(async () => ['passed', 'failed'].includes(await railState(p, id)), 10000, `fast room ${id}`);
      assert.equal(await railState(p, id), 'passed', id);
      assert.ok(await p.evaluate(() => !document.getElementById('runb').disabled), `Run is free again after ${id}`);
    }
    // a reload replays every run; each room shows only its last one
    await p.evaluate(() => { location.hash = 'r1'; });
    await p.click('#runb'); await until(async () => (await railState(p, 'r1')) === 'passed', 10000, 'r1 again');
    await p.reload(); await until(async () => (await railState(p, 'r1')) === 'passed', 10000, 'replay');
    const finished = await p.$$eval('#ledger-rows li', (xs) => xs.filter((x) => /finished/.test(x.textContent)).length);
    assert.equal(finished, 1);
    await p.context().close();
  } finally { rmSync(fast, { recursive: true, force: true }); }
});

test('public/ is built from pages/ (run node pages/build.mjs after editing a body)', () => {
  for (const p of PAGES) {
    const body = readFileSync(join(WEB, 'pages', `${p.file}.body.html`), 'utf8').trim();
    const out = p.file === 'index' ? 'index.html' : p.file === '404' ? '404.html' : join(p.slug, 'index.html');
    assert.equal(readFileSync(join(WEB, 'public', out), 'utf8'), build(p, body), `public/${out} is stale`);
  }
});

test('with no gateway behind it, the server refuses with service-down and never answers for it', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'airlock-web-empty-'));
  try {
    const url = await serve(empty);
    for (const [path, init] of [['/api/session', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }], ['/api/rooms', {}], ['/events', {}]]) {
      const r = await fetch(url + path, init);
      assert.equal(r.status, 503, path);
      assert.equal((await r.json()).code, 'service-down', path);
    }
    const big = await fetch(url + '/api/rooms/r6/run', { method: 'POST', body: 'x'.repeat(20000), headers: { 'content-type': 'application/json' } });
    assert.equal(big.status, 413);
  } finally { rmSync(empty, { recursive: true, force: true }); }
});

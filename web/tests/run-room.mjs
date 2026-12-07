// Run one room headless, wait for it to finish, screenshot it and print its verdict (a helper, not a test):
//   node tests/run-room.mjs r3 1280 dark 60000 out.png      BASE=http://127.0.0.1:8790 to aim it at a running server
import { chromium } from 'playwright';
const [room, w, mode, waitMs, out] = process.argv.slice(2);
const base = process.env.BASE ?? 'http://127.0.0.1:18790';
const b = await chromium.launch();   // headless
const ctx = await b.newContext({ viewport: { width: +w, height: 900 }, colorScheme: mode });
await ctx.addInitScript((m) => localStorage.setItem('airlock-look', JSON.stringify({ theme: 'deep-quiet', mode: m, wall: 'flow' })), mode);
const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
await p.goto(`${base}/stage/#${room}`);
await p.waitForFunction(() => document.getElementById('runsay').textContent || !document.getElementById('runb').disabled).catch(() => {});
if (await p.isDisabled('#runb')) { console.log(room, 'not run:', await p.textContent('#edits')); await p.screenshot({ path: out, fullPage: true }); await b.close(); process.exit(0); }
if (room === 'r9') { await p.click('#plugb'); await p.waitForSelector('#plugb[aria-checked="false"]'); }
await p.click('#runb');
if (room === 'r4' || room === 'r6') { await p.waitForSelector('.approval .gel:not([disabled])', { timeout: 20000 }); for (let y = -1, n = 0; n < 40; n++) { await p.waitForTimeout(400); const now = await p.evaluate(() => scrollY); if (now === y) break; y = now; }   // the card scrolls itself into view smoothly; shoot once it has stopped
  await p.screenshot({ path: out.replace(/(\.\w+)$/, '-ask$1') }); await p.click('.approval .gel'); }
const sel = `#rooms a[data-room="${room}"]`;
await p.waitForFunction((s) => ['passed', 'failed'].includes(document.querySelector(s)?.dataset.state), sel, { timeout: +waitMs }).catch(() => {});
await p.waitForTimeout(400);
await p.evaluate(() => scrollTo(0, 0)); await p.waitForTimeout(300);   // a full-page shot of a scrolled page draws the sticky header mid-page
await p.screenshot({ path: out, fullPage: true });
const state = await p.getAttribute(sel, 'data-state'), toks = await p.$$eval('.verdict .tok', (xs) => xs.map((x) => x.textContent));
console.log(room, state, toks.join(' '), errs.length ? errs : '');
await b.close();

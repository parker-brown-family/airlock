// Run one room headless and screenshot it (a helper, not a test): node tests/run-room.mjs r3 1280 dark 4000 out.png
import { chromium } from 'playwright';
const [room, w, mode, waitMs, out] = process.argv.slice(2);
const base = process.env.BASE ?? 'http://127.0.0.1:18790';
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: +w, height: 900 }, colorScheme: mode });
const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
await p.goto(`${base}/stage/#${room}`, { waitUntil: 'networkidle' }); await p.waitForTimeout(500);
if (room === 'r9') await p.click('#plugb');
await p.click('#runb');
if (room === 'r4') { await p.waitForSelector('.approval .gel:not([disabled])', { timeout: 15000 }); await p.screenshot({ path: out.replace('.png', '-ask.png') }); await p.click('.approval .gel'); }
await p.waitForTimeout(+waitMs);
await p.screenshot({ path: out, fullPage: true }); console.log(out, errs);
await b.close();

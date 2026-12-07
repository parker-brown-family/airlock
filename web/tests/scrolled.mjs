// Screenshots of the stage scrolled mid-way, so the request path sits under the sticky header (a helper, not a test):
//   node tests/scrolled.mjs <outdir> <prefix>       BASE=http://127.0.0.1:18790 by default
import { chromium } from 'playwright';
const [out, prefix] = process.argv.slice(2);
const base = process.env.BASE ?? 'http://127.0.0.1:18790';
const b = await chromium.launch();   // headless
for (const width of [1280, 390]) for (const mode of ['dark', 'light']) {
  const ctx = await b.newContext({ viewport: { width, height: width > 500 ? 900 : 844 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((m) => localStorage.setItem('airlock-look', JSON.stringify({ theme: 'deep-quiet', mode: m, wall: 'flow' })), mode);
  const p = await ctx.newPage();
  await p.goto(`${base}/stage/#r3`); await p.waitForSelector('#runb:not([disabled])');
  await p.click('#runb');
  await p.waitForFunction(() => document.querySelector('#rooms a[data-room="r3"]').dataset.state === 'passed', null, { timeout: 30000 });
  // scroll so the middle of the request path sits right under the header
  await p.evaluate(() => { const h = document.querySelector('.top').getBoundingClientRect().height, r = document.querySelector('#hops').getBoundingClientRect(); scrollTo(0, scrollY + r.top + r.height * 0.35 - h * 0.5); });
  await p.waitForTimeout(400);
  await p.screenshot({ path: `${out}/${prefix}-${width}-${mode}.png` });
  await ctx.close();
}
await b.close();

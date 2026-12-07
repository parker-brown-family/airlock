// Headless screenshots for a person to look at: node tests/shoot.mjs <base> <outdir> [path#hash ...]
// Never opens a window: Playwright's headless Chromium only.
import { chromium } from 'playwright';
const [base, out, ...paths] = process.argv.slice(2);
const b = await chromium.launch();
for (const [w, h] of [[1280, 900], [390, 844]]) for (const mode of ['dark', 'light']) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, colorScheme: mode, deviceScaleFactor: 1 });
  const p = await ctx.newPage();
  for (const path of paths) {
    await p.goto(base + path, { waitUntil: 'networkidle' }); await p.waitForTimeout(800);
    const name = `${out}/${(path.replace(/[\/#]+/g, '-').replace(/^-|-$/g, '') || 'home')}-${w}-${mode}.png`;
    await p.screenshot({ path: name, fullPage: true }); console.log(name);
  }
  await ctx.close();
}
await b.close();

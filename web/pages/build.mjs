// Writes public/*.html from pages/*.body.html, so the header, the keys sheet and the foot exist once.
// Run `node pages/build.mjs` after changing a page; tests/pages.test.mjs fails when public/ is stale.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url)), PUB = join(HERE, '..', 'public');
export const PAGES = [
  { slug: '', file: 'index', title: 'Airlock', tab: 'Airlock', wall: 'robot' },
  { slug: 'stage', file: 'stage', title: 'The stage', tab: 'The stage', wall: 'robot', extra: '<script type="module" src="/stage.js"></script>' },
  { slug: 'how', file: 'how', title: 'How it works', tab: 'How it works', wall: 'elk' },
  { slug: '404', file: '404', title: 'Not here', wall: 'brush', plain: true },
];
const LOGO = '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="13" y="9" width="38" height="46" rx="10" fill="none" stroke="var(--bar)" stroke-width="5" stroke-dasharray="120 18" stroke-linecap="round"/><path d="M32 16v32" stroke="var(--acc)" stroke-width="5" stroke-linecap="round"/></svg>';
const ICONS = {
  look: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18c1.6 0 2-1 1.6-2.2-.5-1.6.5-2.8 2.1-2.8H18a3 3 0 0 0 3-3c0-5.6-4-10-9-10Z"/><circle cx="7.6" cy="11" r="1"/><circle cx="11" cy="7.4" r="1"/><circle cx="15.6" cy="8.6" r="1"/></svg>',
  keys: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/></svg>',
  mode: '<svg data-m="system" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor"/></svg><svg data-m="light" display="none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/><circle cx="12" cy="12" r="4"/></svg><svg data-m="dark" display="none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/></svg>',
  git: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.4"/><circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="9" r="2.4"/><path d="M6 8.4v7.2M18 11.4c0 3.6-6 2.4-10.2 5.2"/></svg>',
};
export const SOURCE = 'https://github.com/parker-brown-family/airlock';
const KEYS = `<dialog id="keys" aria-label="Keys"><h3>▸ AIRLOCK · KEYS</h3><div class="cols">
<div><h4>Every page</h4><dl><dt>t</dt><dd>Theme and background</dd><dt>m</dt><dd>Light, dark or system</dd><dt>w</dt><dd>Wallpaper on or off</dd><dt>?</dt><dd>This list</dd><dt>Esc</dt><dd>Close whatever is open</dd></dl></div>
<div><h4>On the stage</h4><dl><dt>r</dt><dd>Run this room</dd><dt>[ · ]</dt><dd>Previous · next room</dd><dt>1 – 9</dt><dd>Go to that room</dd><dt>a · d</dt><dd>Approve · deny, when a person is asked</dd><dt>p</dt><dd>Room 9: pull or restore the plug</dd></dl></div>
</div><div class="kf">The keys rest while you type in a box. · Esc to close</div></dialog>`;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
export function page(p, body) {
  const tabs = PAGES.filter((x) => !x.plain).map((x, i) => `<a href="/${x.slug ? x.slug + '/' : ''}"${x.slug === p.slug ? ' aria-current="page"' : ''}><i>0${i + 1}</i>${x.tab}</a>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)} · Airlock</title><meta name="description" content="A zero trust harness for AI agents that you can try to break.">
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="preload" href="/fonts/Federo-Regular.woff2" as="font" type="font/woff2" crossorigin><link rel="stylesheet" href="/app.css"><script src="/boot.js"></script></head>
<body data-wall="${p.wall}"><a class="skip" href="#main">Skip to the page</a><div class="wall" aria-hidden="true"><i></i><i></i></div>
<header class="top"><div class="r1"><a class="brand" href="/">${LOGO}AIRLOCK</a><span class="grow"></span>
<button class="ib" id="lookb" type="button" aria-haspopup="true" aria-expanded="false" aria-label="Theme and background" title="Theme and background (t)">${ICONS.look}</button>
<button class="ib" id="keysb" type="button" aria-haspopup="dialog" aria-label="Keys" title="Keys (?)">${ICONS.keys}</button>
<button class="ib" id="mode" type="button">${ICONS.mode}</button>
<a class="ib" href="${SOURCE}" rel="noreferrer" aria-label="The source" title="The source, Apache-2.0">${ICONS.git}</a>
<a class="gel" href="/stage/#r1">Try to break it</a></div>
<nav class="folio" aria-label="Pages">${tabs}</nav>
<div class="pop" id="look" hidden><h4>Theme</h4><div class="sw" id="themes"></div><h4>Background</h4><div class="thumbs" id="walls"></div></div></header>
${body}
${KEYS}
<script src="/app.js"></script>${p.extra ?? ''}</body></html>
`;
}
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const p of PAGES) {
    const body = readFileSync(join(HERE, `${p.file}.body.html`), 'utf8');
    const out = p.file === 'index' ? join(PUB, 'index.html') : p.file === '404' ? join(PUB, '404.html') : join(PUB, p.slug, 'index.html');
    mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, page(p, body.trim()));
    console.log('wrote', out.replace(PUB, 'public'));
  }
}

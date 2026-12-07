// The shell every page shares, ported from Halo (halo-site/src/app.js): wallpaper, theme and light/dark remembered per
// device, the keys sheet, the tooltip card, and where a jump lands. The stage's own behaviour is in stage.js.
(function () {
  'use strict';
  var R = document.documentElement, A = window.AIRLOCK, S = A.S;
  var $ = function (s, r) { return (r || document).querySelector(s); }, $$ = function (s, r) { return [].slice.call((r || document).querySelectorAll(s)); };
  var el = function (t, c, x) { var e = document.createElement(t); if (c) e.className = c; if (x != null) e.textContent = x; return e; };
  var save = function () { try { localStorage.setItem('airlock-look', JSON.stringify(S)); } catch (e) {} };

  // ---- the wallpaper is a setting, not content (web-ux M2): a page switch or a scroll never changes it; in Flow a
  //      reload chooses another, which rises slowly; every other load puts the same one straight back, mid-drift.
  var layers = $$('.wall i'), cur = -1, shownNow = null, KEY = 'airlock-wall';
  var nav = (performance.getEntriesByType('navigation')[0] || {}).type;
  layers.forEach(function (l) { l.style.animationDelay = -(Date.now() / 1000 % 96) + 's'; });
  function showWall(name, still) {
    if (!name || name === shownNow) return; shownNow = name; var url = 'url(/walls/' + name + '.webp)';
    if (still) { cur = 0; var l = layers[0]; l.style.transition = 'none'; l.style.backgroundImage = url; l.classList.add('on'); layers[1].classList.remove('on'); l.getBoundingClientRect(); l.style.transition = ''; return; }
    var img = new Image(); img.onload = img.onerror = function () { if (shownNow !== name) return; cur = (cur + 1) % 2; layers[cur].style.backgroundImage = url; layers[cur].classList.add('on'); layers[1 - cur].classList.remove('on'); };
    img.src = '/walls/' + name + '.webp';
  }
  var ids = A.walls.map(function (w) { return w[0]; }), last = null; try { last = localStorage.getItem(KEY); } catch (e) {}
  var flowShown = ids.indexOf(last) >= 0 ? last : null;
  function flowPick() {
    if (flowShown && nav !== 'reload') return flowShown;
    var rest = ids.filter(function (w) { return w !== flowShown; });
    var next = flowShown ? rest[Math.floor(Math.random() * rest.length)] : (document.body.dataset.wall || ids[0]);
    try { localStorage.setItem(KEY, next); } catch (e) {} flowShown = next; nav = 'navigate'; return next;
  }
  function backdrop(first) {
    R.dataset.wall = S.wall === 'off' ? 'off' : 'on'; if (S.wall === 'off') return;
    var pinned = S.wall && S.wall !== 'flow', name = pinned ? S.wall : flowPick();
    showWall(name, first && (pinned ? nav !== 'reload' : name === last));
  }
  if (layers.length) backdrop(true);

  // ---- look: theme, light/dark/system, wallpaper
  var pop = $('#look'), modeB = $('#mode');
  function paintLook() {
    A.paint();
    $$('[data-theme]', pop).forEach(function (b) { b.setAttribute('aria-pressed', b.dataset.theme === S.theme); });
    $$('[data-w]', pop).forEach(function (b) { b.setAttribute('aria-pressed', b.dataset.w === (S.wall || 'flow')); });
    var label = { system: 'Light or dark: following your system', light: 'Light', dark: 'Dark' }[S.mode] + '. Press to change (m)';
    modeB.setAttribute('aria-label', label); modeB.dataset.tip = label;
    $$('svg', modeB).forEach(function (v) { v.setAttribute('display', v.dataset.m === S.mode ? 'inline' : 'none'); });
  }
  A.themes.forEach(function (t) {
    var b = el('button', '', t.label); b.type = 'button'; b.dataset.theme = t.id; var s = el('span');
    ['bg', 'bg2', 'acc', 'bar', 'fgb'].forEach(function (k) { var i = el('i'); i.style.background = t.dark[k]; s.appendChild(i); });
    b.appendChild(s); b.onclick = function () { S.theme = t.id; save(); paintLook(); }; $('#themes').appendChild(b);
  });
  [['flow', 'Flow'], ['off', 'None']].concat(A.walls).forEach(function (w) {
    var b = el('button'); b.type = 'button'; b.dataset.w = w[0]; b.setAttribute('aria-label', 'Background: ' + w[1]); b.dataset.tip = w[1];
    if (w[0] === 'flow' || w[0] === 'off') { b.className = 'txt'; b.textContent = w[1]; } else b.style.backgroundImage = 'url(/walls/' + w[0] + '-s.webp)';
    b.onclick = function () { S.wall = w[0]; save(); paintLook(); backdrop(); }; $('#walls').appendChild(b);
  });
  var lookB = $('#lookb');
  function flyout(open) { pop.hidden = !open; lookB.setAttribute('aria-expanded', open); if (open) { var f = $('button[aria-pressed=true], button', pop); if (f) f.focus({ preventScroll: true }); } }
  lookB.onclick = function (e) { e.stopPropagation(); flyout(pop.hidden); };
  document.addEventListener('click', function (e) { if (!pop.hidden && !pop.contains(e.target)) flyout(false); });
  modeB.onclick = function () { S.mode = { system: 'light', light: 'dark', dark: 'system' }[S.mode] || 'system'; save(); paintLook(); };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paintLook); paintLook();
  var keys = $('#keys'); $('#keysb').onclick = function () { keys.showModal(); };
  keys.addEventListener('click', function (e) { if (e.target === keys) keys.close(); });

  // ---- single keys for a site you read (web-ux K8); they rest in a text field, under a modifier, or in a dialog
  A.typing = function (e) { var t = e.target; return e.ctrlKey || e.metaKey || e.altKey || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))); };
  addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !pop.hidden) { flyout(false); lookB.focus(); return; }
    if (A.typing(e) || $('dialog[open]')) return;
    if (e.key === '?') { e.preventDefault(); keys.showModal(); }
    else if (e.key === 't') { e.preventDefault(); flyout(pop.hidden); }
    else if (e.key === 'm') modeB.click();
    else if (e.key === 'w') { S.wall = S.wall === 'off' ? 'flow' : 'off'; save(); paintLook(); backdrop(); }
  });

  // ---- tooltips (web-ux 13): one glass card; every title is taken over once, kept for screen readers
  (function () {
    var tip = el('div', 'tip'); tip.id = 'tip'; tip.setAttribute('role', 'tooltip'); document.body.appendChild(tip);
    function adopt(n) {
      var t = n.getAttribute('title'); if (t == null) return; n.removeAttribute('title'); if (!t) return;
      if (!n.dataset.tip) n.dataset.tip = t;
      if (!n.hasAttribute('aria-label') && !n.hasAttribute('aria-description') && n.textContent.trim() !== t) n.setAttribute('aria-description', t);
    }
    $$('[title]').forEach(function (n) { if (!(n instanceof SVGElement)) adopt(n); });
    var on = null, wait = 0, shut = 0;
    function body(n) {
      var ref = n.dataset.tipRef && document.getElementById(n.dataset.tipRef);
      if (ref && ref.content) return ref.content.cloneNode(true);
      var t = n.dataset.tip, f = document.createDocumentFragment(), m = /^(.*\S)\s+\(((?:Ctrl |Alt |Shift )?[^()\s]{1,3})\)$/.exec(t);
      f.appendChild(el('span', 'tip-l', m ? m[1] : t)); if (m) f.appendChild(el('kbd', '', m[2]));
      return f;
    }
    function place(n) {
      var r = n.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight, gap = 10;
      var below = r.top - h - gap < 106, y = below ? r.bottom + gap : r.top - h - gap;   // the header is about 100 px: never under it
      var x = Math.min(innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2));
      tip.style.left = Math.round(x) + 'px'; tip.style.top = Math.round(Math.min(y, innerHeight - h - 8)) + 'px';
      tip.dataset.side = below ? 'below' : 'above'; tip.style.setProperty('--ax', Math.round(Math.min(w - 16, Math.max(16, r.left + r.width / 2 - x))) + 'px');
    }
    function open(n) {
      on = n; var host = n.closest('dialog[open]') || document.body; if (tip.parentNode !== host) host.appendChild(tip);
      tip.textContent = ''; tip.appendChild(body(n)); tip.classList.toggle('tip-rich', !!n.dataset.tipRef); tip.classList.remove('tip-on');
      place(n); requestAnimationFrame(function () { if (on === n) tip.classList.add('tip-on'); });
    }
    function close() { clearTimeout(wait); if (!on) return; on = null; tip.classList.remove('tip-on'); shut = Date.now(); }
    function find(t) { var n = t && t.closest && t.closest('[data-tip],[data-tip-ref],[title]'); if (n && n.hasAttribute('title') && !(n instanceof SVGElement)) adopt(n); return n && (n.dataset.tip || n.dataset.tipRef) ? n : null; }
    document.addEventListener('pointerover', function (e) {
      if (e.pointerType === 'touch') return;
      var n = find(e.target); if (n === on) return; clearTimeout(wait);
      if (!n) { close(); return; }
      wait = setTimeout(function () { open(n); }, on || Date.now() - shut < 500 ? 40 : 320);
    });
    document.addEventListener('pointerout', function (e) { if (!e.relatedTarget) close(); });
    document.addEventListener('focusin', function (e) { var n = find(e.target); if (n && e.target.matches(':focus-visible')) { clearTimeout(wait); open(n); } else close(); });
    document.addEventListener('focusout', close);
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && on) close(); });
    addEventListener('scroll', close, { passive: true, capture: true }); addEventListener('blur', close);
    A.closeTip = close;
  })();

  // ---- every jump lands lit (web-ux F4): full strength for 3 s, then a faint mark until the next landing
  A.land = function (t) {
    if (!t) return; $$('.landed').forEach(function (x) { x.classList.remove('landed', 'settled'); });
    t.classList.add('landed'); setTimeout(function () { t.classList.add('settled'); }, 3000);
  };
  function landHash() { var id = decodeURIComponent(location.hash.slice(1)); if (!id) return; var t = document.getElementById(id); if (t && !t.matches('[data-no-land]')) A.land(t); }
  addEventListener('hashchange', landHash); if (!$('main[data-stage]')) landHash();
  document.addEventListener('click', function (e) { var a = e.target.closest && e.target.closest('a[href^="#"]'); if (a && a.getAttribute('href') === location.hash) setTimeout(landHash, 0); });
})();

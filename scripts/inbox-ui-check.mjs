// Inbox UI check (C7, C8, C9, C10, C11 UI parts, and the mockup match). Local only, not CI.
//
//   npm run build && npm run broker:bundle
//   INBOX_UI_OUT=/path/for/evidence [INBOX_MOCKUP_DIR=/path/to/mockups] node --import tsx scripts/inbox-ui-check.mjs
//
// Runs the real bundled broker on 127.0.0.1 with fictional fixtures (scripts/inbox-fixture.ts),
// logs in with a test-only passcode + TOTP, stubs the non-inbox dashboard APIs, pins the
// browser clock to Sat 2026-12-05 09:00 America/Los_Angeles, and writes screenshots plus a
// JSON report. With INBOX_MOCKUP_DIR it also renders mockups 01/02/03/05 in the same browser
// and compares the geometry of matching elements within stated tolerances.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { AuthStore } from '../server/inbox/auth/store.ts';
import { base32Decode, totp } from '../server/inbox/auth/totp.ts';
import { T0, seed } from './inbox-fixture.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.INBOX_UI_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-ui-'));
const MOCKS = process.env.INBOX_MOCKUP_DIR || '';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PASS = 'ui-check-passcode-test-only';
const WIDTHS = [360, 390, 768, 1280];
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' - ' + detail : ''}`); };

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function startBroker(variant, { enabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `inbox-ui-${variant}-`));
  seed(dir, variant);
  const setup = new AuthStore(dir).setPasscode(PASS);
  if (enabled) fs.writeFileSync(path.join(dir, 'inbox-enabled'), 'on');
  const port = await freePort();
  const proc = spawn(process.execPath, [path.join(ROOT, 'dist-server/server.mjs')], {
    env: { PATH: process.env.PATH, BROKER_BIND: '127.0.0.1', PORT: String(port), INBOX_DATA_DIR: dir, CONFIG_PATH: path.join(dir, 'config.json') },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  // Owner login: passcode -> enrolment ticket -> confirm with a TOTP from the test secret.
  const post = (p, body, cookie = '') => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const t1 = await (await post('/api/auth/login', { passcode: PASS, setup })).json();
  const conf = await post('/api/auth/enrol/confirm', { id: t1.enrol.id, code: totp(base32Decode(t1.enrol.secret), Date.now()) });
  const cookie = conf.headers.get('set-cookie').split(';')[0];
  return { dir, port, base, proc, cookie, secret: t1.enrol.secret, stop: () => proc.kill() };
}

const CONFIG = {
  title: 'Haven Lab',
  categories: [
    { name: 'Services', apps: [{ name: 'Media', url: 'https://example.com/media', description: 'library' }, { name: 'Notes', url: 'https://example.com/notes', description: 'wiki' }, { name: 'Photos', url: 'https://example.com/photos', description: 'gallery' }] },
    { name: 'Infra', apps: [{ name: 'Proxmox', url: 'https://example.com/pve', description: 'hosts' }, { name: 'Backups', url: 'https://example.com/pbs', description: 'jobs' }, { name: 'Docker', url: 'https://example.com/docker', description: 'stacks' }] },
  ],
};
const env = (data) => JSON.stringify({ ok: true, stale: false, ts: T0, data });
const STUBS = {
  '/api/dr7': { wan: { status: 'up', down_mbps: 100, up_mbps: 20, latency_ms: 12, ip: null, port: 'eth0' }, clients: { total: 1, wired: 1, wireless: 0 }, radios: [], gateway: { cpu_pct: 1, mem_pct: 2, temp_c: null, uptime_days: 1 }, poe: { used_w: 0, max_w: 0 } },
  '/api/lab': { state: 'ok', groups: { proxmox: 'ok', backups: 'ok', docker: 'ok' }, findings: [], hosts: [], sources: { proxmox: { state: 'ok' }, backups: { state: 'ok' }, docker: { state: 'ok' } } },
  '/api/adguard': { queries: 12400, blocked: 1860, blocked_pct: 15, protection_enabled: true, protection_disabled_duration_ms: 0, running: true },
  '/api/status': {}, '/api/repos': [], '/api/issues': [],
};

const browser = await chromium.launch({ executablePath: fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined, headless: true });

async function newPage(b, width, { login = true, height = 900, reduced = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, timezoneId: 'America/Los_Angeles', locale: 'en-US', reducedMotion: reduced ? 'reduce' : 'no-preference' });
  if (login) {
    const [k, v] = b.cookie.split('=');
    await ctx.addCookies([{ name: k, value: v, domain: 'localhost', path: '/', httpOnly: true, secure: true, sameSite: 'Strict' }]);
  }
  const page = await ctx.newPage();
  await page.clock.install({ time: new Date(T0) });
  await page.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/config.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(CONFIG) });
    if (u.pathname.startsWith('/api/') && !u.pathname.startsWith('/api/inbox') && !u.pathname.startsWith('/api/auth') && u.pathname !== '/api/config') {
      return route.fulfill({ contentType: 'application/json', body: env(STUBS[u.pathname] ?? {}) });
    }
    if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') return route.continue();
    return route.continue();
  });
  return { ctx, page };
}

async function goto(page, b, hash = '') {
  await page.goto(`${b.base}/${hash}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.app-version');
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
}
async function openPanel(page) {
  await page.click('.ib-inbox-btn');
  await page.waitForSelector('.ib-macro');
  await page.waitForTimeout(150);
}

// ─── measurements in the page ────────────────────────────────────────────────
const measure = {
  noHScroll: (p) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  headerOneRow: (p) => p.evaluate(() => {
    const h = document.querySelector('header'); const kids = [...h.querySelectorAll(':scope > div, .hdr-right > *')].filter((e) => e.getBoundingClientRect().width > 0);
    const r = h.getBoundingClientRect();
    const right = h.querySelector('.hdr-right').getBoundingClientRect(); const brand = h.querySelector('.brand').getBoundingClientRect();
    const oneRow = Math.abs((right.top + right.height / 2) - (brand.top + brand.height / 2)) < 8 && r.height < 80;
    const inside = kids.every((k) => { const b = k.getBoundingClientRect(); return b.right <= r.right + 0.5 && b.left >= r.left - 0.5; });
    return { oneRow, inside, height: Math.round(r.height) };
  }),
  tapTargets: (p, scope) => p.evaluate((scope) => {
    const bad = [];
    const els = [...document.querySelectorAll(`${scope} :is(button, a[href], input, select, textarea, summary, [role="tab"])`)]
      .filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(e).visibility !== 'hidden'; });
    const hits = (e, x, y) => { const at = document.elementFromPoint(x, y); return at && (at === e || e.contains(at)); };
    for (const e of els) {
      const b = e.getBoundingClientRect();
      if (b.bottom < 0 || b.top > innerHeight) continue;
      let h = b.height, w = b.width;
      const cx = b.left + b.width / 2, cy = b.top + b.height / 2;
      if (h < 44 && hits(e, cx, cy - 21.5) && hits(e, cx, cy + 21.5)) h = 44;
      if (w < 44 && hits(e, cx - 21.5, cy) && hits(e, cx + 21.5, cy)) w = 44;
      if (h < 44 || w < 44) bad.push(`${e.tagName.toLowerCase()}.${(e.className || '').toString().split(' ')[0]} "${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 24)}" ${Math.round(w)}x${Math.round(h)}`);
    }
    return { count: els.length, bad };
  }, scope),
  contrast: (p, scope) => p.evaluate((scope) => {
    const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return [0, 0, 0, 0]; const v = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return [v[0], v[1], v[2], v[3] ?? 1]; };
    const over = (top, bot) => { const a = top[3] + bot[3] * (1 - top[3]); if (!a) return [0, 0, 0, 0]; return [0, 1, 2].map((i) => (top[i] * top[3] + bot[i] * bot[3] * (1 - top[3])) / a).concat(a); };
    const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const bgOf = (el) => { const stack = []; for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c[3] > 0) stack.push(c); } let bg = [10, 12, 18, 1]; for (let i = stack.length - 1; i >= 0; i--) bg = over(stack[i], bg); return bg; };
    const out = []; let min = 99;
    const walker = document.createTreeWalker(document.querySelector(scope) || document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (!el || seen.has(el) || !walker.currentNode.textContent.trim()) continue;
      seen.add(el);
      const b = el.getBoundingClientRect(); if (!b.width || b.bottom < 0 || b.top > innerHeight) continue;
      const cs = getComputedStyle(el);
      let fg = parse(cs.color); const bg = bgOf(el); fg = over([...fg.slice(0, 3), fg[3] * Number(cs.opacity)], bg);
      const L1 = lum(fg), L2 = lum(bg); const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      if (ratio < min) min = ratio;
      if (ratio < 4.5) out.push(`${el.tagName.toLowerCase()}.${el.className} "${el.textContent.trim().slice(0, 20)}" ${ratio.toFixed(2)}`);
    }
    return { min: Number(min.toFixed(2)), bad: out };
  }, scope),
  versionLabel: (p) => p.evaluate(() => {
    const v = document.querySelector('.app-version'); const b = v.getBoundingClientRect();
    const at = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { text: v.textContent.trim(), hit: at === v || v.contains(at), right: Math.round(innerWidth - b.right), bottom: Math.round(innerHeight - b.bottom) };
  }),
  // Header and panel must not overlap at rest; the fixed version chip may sit over the panel's
  // padded corner (as in mockup 02) but must never cover a control: scroll to the end and check.
  overlap: (p) => p.evaluate(async () => {
    window.scrollTo(0, 0);
    const pnl = document.querySelector('.ib-panel');
    if (pnl) pnl.scrollTop = 0;
    await new Promise((r) => requestAnimationFrame(r));
    const r = (s) => document.querySelector(s)?.getBoundingClientRect();
    const inter = (a, b) => a && b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const headerPanel = inter(r('header'), r('.ib-panel'));
    const covered = [];
    for (const y of [0, 1e6]) {
      window.scrollTo(0, y); if (pnl) pnl.scrollTop = y;
      await new Promise((res) => requestAnimationFrame(res));
      const vl = r('.app-version');
      for (const c of document.querySelectorAll('.ib-panel :is(button, a, input, select, textarea)')) if (inter(c.getBoundingClientRect(), vl)) covered.push((c.textContent || '').trim().slice(0, 20));
    }
    window.scrollTo(0, 0); if (pnl) pnl.scrollTop = 0;
    return { headerPanel, controlsUnderVersion: covered };
  }),
};

// ─── geometry of mockup vs product ───────────────────────────────────────────
const PAIRS = [
  ['inbox pill', '.inbox-btn', '.ib-inbox-btn'],
  ['badge', '.badge', '.ib-badge'],
  ['version chip', '.app-version', '.app-version'],
  ['panel', '.panel', '.ib-panel'],
  ['panel close', '.close', '.ib-close'],
  ['toggle', '.toggle', '.ib-toggle'],
  ['toggle tab', '.toggle button', '.ib-toggle button'],
  ['filter chip', '.chipf', '.ib-chipf'],
  ['first card', '.macro', '.ib-macro'],
  ['card title', '.macro .title', '.ib-macro .ib-title'],
  ['id chip', '.meta .id', '.ib-meta .ib-id'],
  ['P chip', '.meta .p', '.ib-meta .ib-p'],
  ['micro row', '.micro', '.ib-micro'],
  ['checkbox', '.check', '.ib-check'],
  ['action button', '.actions .btn', '.ib-actions .ib-btn'],
  ['confirm card', 'div[style*="--bad"]', '.ib-confirm'],
];
async function geom(page, sel, mock) {
  return page.evaluate(({ sel, mock }) => {
    const all = [...document.querySelectorAll(sel)].filter((e) => e.getBoundingClientRect().width > 0 && (!mock || !e.closest('.caption')));
    const e = all[0]; if (!e) return null;
    const b = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    return { w: b.width, h: b.height, left: b.left, right: innerWidth - b.right, radius: parseFloat(cs.borderTopLeftRadius) || 0, font: parseFloat(cs.fontSize) };
  }, { sel, mock });
}
async function compareMockup(name, file, width, prep, opts = {}) {
  const pairs = [...PAIRS.filter(([l]) => !(opts.skip || []).includes(l)), ...(opts.extra || [])];
  const minRows = opts.minRows ?? 6;
  if (!MOCKS) return;
  const mctx = await browser.newContext({ viewport: { width, height: width > 1000 ? 608 : 1024 }, deviceScaleFactor: 2 });
  const mp = await mctx.newPage();
  await mp.goto('file://' + path.join(MOCKS, file));
  await mp.addStyleTag({ content: '.mock-tag,.caption{visibility:hidden}' });
  await mp.evaluate(() => document.fonts.ready);
  const { page, b } = await prep();
  const rows = [];
  for (const [label, ms, ps] of pairs) {
    const m = await geom(mp, ms, true); const p = await geom(page, ps, false);
    if (!m || !p) continue;
    // Tolerances: 6 px or 8 % for sizes, 10 px for edge offsets, 2 px radius, 1 px font.
    const tol = (a, c) => Math.abs(a - c) <= Math.max(6, 0.08 * Math.max(a, c));
    const dims = { w: label.match(/card|panel|toggle|confirm|title|micro row/) ? tol(m.w, p.w) || Math.abs(m.w - p.w) <= 16 : tol(m.w, p.w), h: label.match(/card|title|panel|micro row|confirm/) ? true : tol(m.h, p.h), radius: Math.abs(m.radius - p.radius) <= 2, font: Math.abs(m.font - p.font) <= 1 };
    const edge = label.match(/panel|pill|version|close/) ? Math.abs(m.right - p.right) <= 10 : true;
    const ok = dims.w && dims.h && dims.radius && dims.font && edge;
    rows.push({ label, ok, mock: { w: Math.round(m.w), h: Math.round(m.h), r: m.radius, f: m.font, right: Math.round(m.right) }, ours: { w: Math.round(p.w), h: Math.round(p.h), r: p.radius, f: p.font, right: Math.round(p.right) } });
  }
  const failed = rows.filter((r) => !r.ok);
  check(`mockup ${name} geometry (${rows.length} elements)`, rows.length >= minRows && failed.length === 0, failed.map((r) => `${r.label} mock ${JSON.stringify(r.mock)} ours ${JSON.stringify(r.ours)}`).join('; '));
  fs.writeFileSync(path.join(OUT, `compare-${name}.json`), JSON.stringify(rows, null, 2));
  // Side-by-side composite: mockup left, product right, same width and scale.
  const mockPng = await mp.screenshot({ fullPage: false });
  const ourPng = await page.screenshot({ fullPage: false });
  const comp = await browser.newContext({ viewport: { width: width * 2 + 24, height: width > 1000 ? 608 : 1024 }, deviceScaleFactor: 1 });
  const cp = await comp.newPage();
  const src = (buf) => 'data:image/png;base64,' + buf.toString('base64');
  await cp.setContent(`<body style="margin:0;background:#222;display:flex;gap:24px;color:#fff;font:14px sans-serif">
    <figure style="margin:0;width:${width}px"><img src="${src(mockPng)}" style="width:${width}px"></figure>
    <figure style="margin:0;width:${width}px"><img src="${src(ourPng)}" style="width:${width}px"></figure></body>`);
  await cp.waitForTimeout(200);
  await cp.screenshot({ path: path.join(OUT, `compare-${name}.png`) });
  await comp.close(); await mctx.close(); await page.context().close(); void b;
}

const main = await startBroker('main');
try {
  // ── C7 / C8 at every width, panel closed and open ──
  for (const w of WIDTHS) {
    const { page, ctx } = await newPage(main, w, { height: w === 360 ? 640 : 900 });
    await goto(page, main);
    await page.waitForSelector('.ib-badge');
    const badge = await page.textContent('.ib-badge');
    if (w === 390) check('C5 badge shows 3 for the fixture', badge === '3', badge);
    await page.screenshot({ path: path.join(OUT, `header-${w}.png`) });
    const hdr = await measure.headerOneRow(page);
    check(`C8 header one row, no overflow @${w}`, hdr.oneRow && hdr.inside, JSON.stringify(hdr));
    const tt = await measure.tapTargets(page, 'header');
    check(`C8 header tap targets >= 44 @${w}`, tt.bad.length === 0, tt.bad.join('; '));
    await openPanel(page);
    await page.screenshot({ path: path.join(OUT, `panel-wip-${w}.png`) });
    await page.screenshot({ path: path.join(OUT, `panel-wip-${w}-full.png`), fullPage: true });
    check(`C8 no horizontal scroll @${w}${w === 360 ? 'x640' : ''}`, await measure.noHScroll(page));
    const pt = await measure.tapTargets(page, '.ib-panel');
    check(`C8 panel tap targets >= 44 @${w}`, pt.bad.length === 0, pt.bad.join('; '));
    const cr = await measure.contrast(page, '.ib-panel');
    const ch = await measure.contrast(page, 'header');
    check(`C8 contrast >= 4.5 (panel min ${cr.min}, header min ${ch.min}) @${w}`, cr.bad.length === 0 && ch.bad.length === 0, [...cr.bad, ...ch.bad].join('; '));
    const vl = await measure.versionLabel(page);
    check(`C7 version label v${VERSION}, bottom right, hit-testable with panel open @${w}`, vl.text === `v${VERSION}` && vl.hit && vl.right <= 16 && vl.bottom <= 16, JSON.stringify(vl));
    const ov = await measure.overlap(page);
    check(`C8 no overlap header/panel/version @${w}`, !ov.headerPanel && ov.controlsUnderVersion.length === 0, JSON.stringify(ov));
    const toggleVisible = await page.evaluate(() => { const b = document.querySelector('.ib-toggle').getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight && b.width > 0; });
    check(`C8 toggle reachable @${w}`, toggleVisible);
    // Esc closes and returns focus to the Inbox button
    await page.focus('.ib-panel');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    const closed = await page.evaluate(() => !document.querySelector('.ib-panel') && document.activeElement?.classList.contains('ib-inbox-btn'));
    check(`C8 Esc closes the panel, focus back on the button @${w}`, closed);
    await openPanel(page);
    await page.click('.ib-close');
    check(`C8 close button closes @${w}`, await page.evaluate(() => !document.querySelector('.ib-panel')));
    await ctx.close();
  }

  // ── views, cascade dialog, deep link (390) ──
  {
    const { page, ctx } = await newPage(main, 390, { height: 1024 });
    await goto(page, main);
    await openPanel(page);
    await page.click('.ib-toggle button:has-text("complete")');
    await page.waitForSelector('.ib-macro-done');
    await page.screenshot({ path: path.join(OUT, 'panel-complete-390.png') });
    const doneIds = await page.$$eval('.ib-macro .ib-id', (e) => e.map((x) => x.textContent));
    check('C3 complete view shows only complete items', doneIds.join() === 'reef-amber-4,moss-quill-1' || doneIds.join() === 'moss-quill-1,reef-amber-4', doneIds.join());
    await page.click('.ib-toggle button:has-text("all")');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(OUT, 'panel-all-390.png') });
    await page.click('.ib-toggle button:has-text("wip")');
    await page.waitForTimeout(300);
    await page.click('.ib-macro >> nth=0 >> button:has-text("Complete...")');
    await page.waitForSelector('.ib-confirm');
    const cc = await page.textContent('.ib-confirm');
    check('C2 cascade dialog names the id and the open count', /Complete dove-tango-1\?/.test(cc) && /3 micro tasks are still wip/.test(cc) && /Complete goal and all 3 micros/.test(cc), cc);
    check('C2 cascade dialog focuses the primary button', await page.evaluate(() => document.activeElement?.textContent?.startsWith('Complete goal')));
    await page.screenshot({ path: path.join(OUT, 'panel-cascade-390.png') });
    await page.keyboard.press('Escape');
    check('C2 Esc cancels the confirm', await page.evaluate(() => !document.querySelector('.ib-confirm')));
    const order = await page.$$eval('.ib-macro >> nth=0', () => 0).catch(() => 0); void order;
    const microOrder = await page.$$eval('.ib-macro:first-of-type .ib-micro', (e) => e.map((x) => x.classList.contains('ib-done')));
    check('C6 micros: complete ones last', microOrder.length === 4 && microOrder[3] === true && !microOrder.slice(0, 3).some(Boolean), JSON.stringify(microOrder));
    const pr = await page.$eval('a.ib-pr', (a) => ({ href: a.getAttribute('href'), rel: a.getAttribute('rel') }));
    check('C6 links render with rel=noopener noreferrer and the stored URL', pr.rel === 'noopener noreferrer' && /^https:\/\/example\.com\//.test(pr.href), JSON.stringify(pr));
    // keyboard focus visible
    await page.keyboard.press('Tab');
    const fv = await page.evaluate(() => { const a = document.activeElement; const s = getComputedStyle(a); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2; });
    check('C8 keyboard focus is visible', fv);
    await ctx.close();

    const d = await newPage(main, 390, { height: 1024 });
    await goto(d.page, main, '#inbox/dove-tango-1');
    await d.page.waitForSelector('#ib-detail-title');
    const t = await d.page.textContent('.ib-detail .ib-meta .ib-id');
    check('C9 #inbox/dove-tango-1 opens that item', t === 'dove-tango-1', t);
    await d.page.screenshot({ path: path.join(OUT, 'deeplink-390.png'), fullPage: true });
    await d.ctx.close();
  }

  // ── reduced motion and the login / enrol screens ──
  {
    const { page, ctx } = await newPage(main, 390, { reduced: true });
    await goto(page, main);
    const anim = await page.evaluate(() => { const e = document.createElement('div'); e.className = 'ib-skel'; document.body.append(e); const n = getComputedStyle(e).animationName; e.remove(); return n; });
    check('C8 prefers-reduced-motion stops the skeleton animation', anim === 'none', anim);
    await ctx.close();
    const anon = await newPage(main, 390, { login: false });
    await goto(anon.page, main);
    await anon.page.click('.ib-inbox-btn');
    await anon.page.waitForSelector('form[aria-label="Owner login"]');
    await anon.page.screenshot({ path: path.join(OUT, 'login-390.png') });
    const lt = await measure.tapTargets(anon.page, '.ib-panel');
    check('C8 login view tap targets >= 44', lt.bad.length === 0, lt.bad.join('; '));
    // C11: config pencil without a session -> prompts login (no silent failure)
    await anon.page.click('button[aria-label="Edit dashboard config"]');
    await anon.page.click('button:has-text("Save to GitHub")');
    await anon.page.waitForTimeout(400);
    const msg = await anon.page.evaluate(() => document.body.innerText.includes('Log in to save'));
    check('C11 config save without a session says "Log in to save" and shows the login in the editor', msg && !!(await anon.page.$('.cfg-modal form[aria-label="Owner login"]')));
    await anon.page.screenshot({ path: path.join(OUT, 'config-login-390.png') });
    await anon.ctx.close();
  }

  // ── C11 with a session: the save reaches the GitHub step (auth passed) ──
  {
    const { page, ctx } = await newPage(main, 1280);
    await goto(page, main);
    await page.click('button[aria-label="Edit dashboard config"]');
    const [resp] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/config') && r.request().method() === 'PUT', { timeout: 15000 }),
      page.click('button:has-text("Save to GitHub")'),
    ]);
    check('C11 config save after login passes auth (no 401/403)', ![401, 403].includes(resp.status()), String(resp.status()));
    await ctx.close();
  }

  // ── mockup match ──
  if (MOCKS) {
    await compareMockup('01-header-badge', '01-header-badge.html', 390, async () => { const n = await newPage(main, 390, { height: 1024 }); await goto(n.page, main); await n.page.waitForSelector('.ib-badge'); return { page: n.page, b: main }; }, { minRows: 3 });
    await compareMockup('02-inbox-panel-wip', '02-inbox-panel-wip.html', 390, async () => { const n = await newPage(main, 390, { height: 1024 }); await goto(n.page, main); await openPanel(n.page); return { page: n.page, b: main }; });
    await compareMockup('03-toggle-complete-all', '03-toggle-complete-all.html', 390, async () => {
      const n = await newPage(main, 390, { height: 1024 }); await goto(n.page, main); await openPanel(n.page);
      await n.page.click('.ib-toggle button:has-text("complete")'); await n.page.waitForSelector('.ib-macro-done'); return { page: n.page, b: main };
    });
    await compareMockup('03-cascade', '03-toggle-complete-all.html', 390, async () => {
      const n = await newPage(main, 390, { height: 1024 }); await goto(n.page, main); await openPanel(n.page);
      await n.page.click('.ib-macro >> nth=0 >> button:has-text("Complete...")'); await n.page.waitForSelector('.ib-confirm');
      await n.page.evaluate(() => document.querySelector('.ib-confirm').scrollIntoView({ block: 'center' })); return { page: n.page, b: main };
    }, { skip: ['action button'], extra: [['confirm button', 'div[style*="--bad"] .btn', '.ib-confirm .ib-btn']] });
    await compareMockup('05-header-desktop', '05-header-desktop.html', 1280, async () => { const n = await newPage(main, 1280, { height: 608 }); await goto(n.page, main); await openPanel(n.page); return { page: n.page, b: main }; });
  } else {
    check('mockup match', false, 'INBOX_MOCKUP_DIR not set: comparison skipped');
  }
} finally { main.stop(); }

// ── extra fixtures: 240 items scroll, long title, 99+, empty, flag off ──
for (const [variant, fn] of [
  ['many', async (b) => {
    for (const w of [390, 1280]) {
      const { page, ctx } = await newPage(b, w, { height: w === 1280 ? 800 : 900 });
      await goto(page, b); await openPanel(page);
      const n = await page.$$eval('.ib-macro', (e) => e.length);
      const scroll = await page.evaluate((w) => {
        if (w >= 1100) { const p = document.querySelector('.ib-panel'); const before = p.scrollTop; p.scrollTop = 5000; return p.scrollHeight > p.clientHeight && p.scrollTop > before; }
        window.scrollTo(0, 99999); return window.scrollY > 0;
      }, w);
      check(`C8 240-item panel scrolls @${w} (${n} cards)`, n >= 200 && scroll);
      await ctx.close();
    }
  }],
  ['long', async (b) => {
    const { page, ctx } = await newPage(b, 360, { height: 640 });
    await goto(page, b); await openPanel(page);
    const t = await page.evaluate(() => { const e = [...document.querySelectorAll('.ib-title-btn')].find((x) => x.textContent.length > 150); const r = e.getBoundingClientRect(); return { title: e.getAttribute('title')?.length ?? 0, clamped: (() => { const s = e.querySelector(".ib-title-text") || e; return s.scrollHeight > s.clientHeight + 1; })(), fits: r.right <= innerWidth }; });
    check('C8 long title truncates with a tooltip, no overflow @360', t.title > 150 && t.clamped && t.fits && await measure.noHScroll(page), JSON.stringify(t));
    const tag = await page.evaluate(() => { const e = [...document.querySelectorAll('.ib-tag')].find((x) => x.textContent.length > 30); const r = e.getBoundingClientRect(); return r.right <= innerWidth; });
    check('C8 long assignee name stays inside @360', tag);
    await page.screenshot({ path: path.join(OUT, 'long-title-360.png') });
    await ctx.close();
  }],
  ['badge99', async (b) => {
    const { page, ctx } = await newPage(b, 360, { height: 640 });
    await goto(page, b); await page.waitForSelector('.ib-badge');
    const r = await page.evaluate(() => { const e = document.querySelector('.ib-badge'); const r = e.getBoundingClientRect(); return { text: e.textContent, inside: r.right <= innerWidth && e.scrollWidth <= e.clientWidth + 1 }; });
    check('C5 99+ shows without overflow @360', r.text === '99+' && r.inside && (await measure.headerOneRow(page)).oneRow, JSON.stringify(r));
    await page.locator('header').screenshot({ path: path.join(OUT, 'badge-99plus-360.png') });
    await ctx.close();
  }],
  ['empty', async (b) => {
    const { page, ctx } = await newPage(b, 390);
    await goto(page, b);
    check('C5 empty inbox shows no badge element', !(await page.$('.ib-badge')));
    await page.click('.ib-inbox-btn'); await page.waitForSelector('.ib-empty');
    await page.screenshot({ path: path.join(OUT, 'empty-390.png') });
    await ctx.close();
  }],
]) {
  const b = await startBroker(variant);
  try { await fn(b); } finally { b.stop(); }
}
{
  const b = await startBroker('main', { enabled: false });
  try {
    const { page, ctx } = await newPage(b, 390);
    await goto(page, b);
    check('C10 flag off: no Inbox button', !(await page.$('.ib-inbox-btn')));
    const r = await page.evaluate(() => fetch('/api/inbox/items').then((x) => x.status));
    check('C10 flag off: /api/inbox/* is 404', r === 404, String(r));
    await ctx.close();
  } finally { b.stop(); }
}

await browser.close();
const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ version: VERSION, at: new Date().toISOString(), results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} checks passed; evidence in ${OUT}`);
process.exit(failed.length ? 1 : 0);

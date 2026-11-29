/**
 * Haven Lab — local broker
 *
 * Serves /api/dr7, /api/repos, /api/proxmox, /api/adguard, /api/status, /api/lab, /config.json
 * and static assets from ../dist.
 *
 * Configuration via environment variables (or .env file):
 *
 *   UNIFI_URL / UNIFI_HOST   UniFi OS base (https://192.168.x.x)
 *   UNIFI_API_KEY            UniFi OS API key (preferred — no CSRF)
 *   UNIFI_USER / UNIFI_PASS  session login fallback
 *   UNIFI_SITE               optional site id (else auto-discover)
 *   UNIFI_API_PREFIX         force path prefix: "" or "/proxy/network"
 *                            (blank = try both; UniFi OS often needs /proxy/network)
 *   GITHUB_TOKEN             RO PAT for repo list / issues / PRs
 *   GITHUB_WRITE_TOKEN       RW PAT for Save-to-GitHub (config only); falls back to GITHUB_TOKEN
 *   GITHUB_RO_TOKEN          optional alias for GITHUB_TOKEN
 *   GITHUB_USER              login user (fallback only; prefer full_name from API)

 *   PROXMOX_URL      https://192.168.1.10:8006
 *   PROXMOX_TOKEN    PVEAPIToken=user@pam!id=secret
 *   PROXMOX_NODE     pve
 *   ADGUARD_URL      http://192.168.1.20
 *   ADGUARD_USER     admin
 *   ADGUARD_PASS     <password>
 *   KUMA_URL         Uptime Kuma base (http://kuma.lan:3001) — optional, for /api/status
 *   KUMA_API_KEY     Uptime Kuma API key (Settings → API Keys) for its /metrics
 *   PBS_HOST         Proxmox Backup Server (port 8007 defaulted) — optional, for /api/lab
 *   PBS_TOKENID      user@pbs!tokenname (Audit role on /)
 *   PBS_SECRET       token secret
 *   PORTAINER_HOST   Portainer (https://portainer.lan:9443) — optional, for /api/lab
 *   PORTAINER_TOKEN  access token (X-API-Key) of a non-admin user with access to the environments
 *   LAB_EXPECTED_STOPPED  comma list of guest/container names or vmids that are off on purpose
 *   CONFIG_PATH      /etc/haven/config.json        (default: ../public/config.json)
 *   PORT             3000
 *   HOST             bind address (default 127.0.0.1 — nginx proxies /api to it)
 *   CONFIG_WRITE_SECRET  shared secret required for PUT /api/config (saves are
 *                        disabled until it is set)
 *   ALLOWED_ORIGINS  optional comma list of extra origins allowed to save
 *                    (e.g. https://home.lan.example.com)
 */

import http from 'node:http';
import crypto from 'node:crypto';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── env helpers ───────────────────────────────────────────────────────────────
const e = (k: string, fb = '') => process.env[k] ?? fb;
// UniFi — UNIFI_HOST is the base URL (with or without https://);
// falls back to UNIFI_URL for backwards compat
const _unifiHost    = e('UNIFI_HOST') || e('UNIFI_URL', 'https://192.168.1.1');
const UNIFI_URL     = _unifiHost.startsWith('http') ? _unifiHost : `https://${_unifiHost}`;
const UNIFI_API_KEY = e('UNIFI_API_KEY');
const UNIFI_USER    = e('UNIFI_USER');
const UNIFI_PASS    = e('UNIFI_PASS');
const UNIFI_SITE    = e('UNIFI_SITE'); // optional override; auto-discovered if blank
// UniFi OS on UDR/UDM often exposes Network app under /proxy/network (UniFiHUD uses root
// when BaseAddress is set correctly; we probe both unless UNIFI_API_PREFIX is set).
const UNIFI_API_PREFIX_ENV = e('UNIFI_API_PREFIX'); // "" allowed via explicit empty? use sentinel
const UNIFI_PREFIX_FORCED = process.env.UNIFI_API_PREFIX !== undefined;

// Two-token model: RO for dashboard reads; optional RW for config commits only.
const GH_TOKEN_RO   = e('GITHUB_TOKEN') || e('GITHUB_RO_TOKEN');
const GH_TOKEN_RW   = e('GITHUB_WRITE_TOKEN') || e('GITHUB_TOKEN_RW') || GH_TOKEN_RO;
const GH_USER       = e('GITHUB_USER', 'kilrkrow');
// Uptime Kuma — optional; /api/status falls back to direct probes without it
const KUMA_URL      = e('KUMA_URL') ? normalizeUrl(e('KUMA_URL'), 'http') : '';
const KUMA_API_KEY  = e('KUMA_API_KEY');

/** Ensure scheme; if no explicit port, apply defaultPort (Proxmox API is :8006). */
function normalizeUrl(hostOrUrl: string, defaultScheme: 'http' | 'https', defaultPort?: number): string {
  let h = (hostOrUrl || '').trim();
  if (!h) h = defaultScheme === 'https' ? 'https://127.0.0.1' : 'http://127.0.0.1';
  if (!/^https?:\/\//i.test(h)) h = `${defaultScheme}://${h}`;
  const u = new URL(h);
  if (defaultPort && !u.port) u.port = String(defaultPort);
  // URL.toString() may add trailing slash
  return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`.replace(/\/$/, '');
}

// Proxmox — assemble PVEAPIToken string from PROXMOX_TOKENID + PROXMOX_SECRET
// or fall back to a pre-assembled PROXMOX_TOKEN for backwards compat
const _pxHost       = e('PROXMOX_HOST') || e('PROXMOX_URL', 'https://127.0.0.1:8006');
const PX_URL        = normalizeUrl(_pxHost, 'https', 8006);
const _pxTokenId    = e('PROXMOX_TOKENID');
const _pxSecret     = e('PROXMOX_SECRET');
const PX_TOKEN      = _pxTokenId && _pxSecret
  ? `PVEAPIToken=${_pxTokenId}=${_pxSecret}`
  : e('PROXMOX_TOKEN');
const PX_NODE       = e('PROXMOX_NODE',  'pve');

// AdGuard — ADGUARD_HOST accepts plain hostname or full URL (default http, not https)
const _agHost       = e('ADGUARD_HOST') || e('ADGUARD_URL', 'http://127.0.0.1');
const AG_URL        = normalizeUrl(_agHost, 'http');
const AG_USER       = e('ADGUARD_USER',  'admin');
const AG_PASS       = e('ADGUARD_PASS');
const PORT          = parseInt(e('PORT', '3000'), 10);
// Loopback by default: nginx on the same host proxies /api, so nothing else on
// the LAN needs to reach the broker directly. Set HOST=0.0.0.0 to opt out.
const HOST          = e('HOST', '127.0.0.1');
const CONFIG_WRITE_SECRET = e('CONFIG_WRITE_SECRET');
const ALLOWED_ORIGINS = e('ALLOWED_ORIGINS').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR   = path.resolve(__dirname, '../dist');
// Live LXC: nginx serves config.json from /var/www/html (NOT the broker). Prefer that path.
const CONFIG_PATH = e('CONFIG_PATH')
  || (fs.existsSync('/var/www/html/config.json') ? '/var/www/html/config.json' : '')
  || (fs.existsSync('/var/www/havenlab/config.json') ? '/var/www/havenlab/config.json' : '')
  || (fs.existsSync(path.join(DIST_DIR, 'config.json')) ? path.join(DIST_DIR, 'config.json') : path.join(DIST_DIR, 'config.json'));

// ─── envelope ─────────────────────────────────────────────────────────────────
interface Envelope<T> { ok: boolean; stale: boolean; mock?: boolean; ts: number | null; data: T | null; error?: string; }
function ok<T>(data: T): Envelope<T>         { return { ok: true,  stale: false, ts: Date.now(), data }; }
function stale<T>(data: T): Envelope<T>      { return { ok: false, stale: true,  ts: Date.now(), data }; }
function fail<T>(error: string): Envelope<T> { return { ok: false, stale: true,  ts: null, data: null, error }; }

// ─── raw HTTP fetch (Node built-in, no deps) ──────────────────────────────────
interface FetchOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  rejectUnauthorized?: boolean;
  cookies?: Map<string, string>;
  /** Default 8000 — prevent hung Proxmox/UniFi from wedging the broker. */
  timeoutMs?: number;
}

function rawFetch(url: string, opts: FetchOpts = {}): Promise<{ status: number; headers: Record<string, string[]>; body: string; rawHeaders: string[] }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const cookieHeader = opts.cookies && opts.cookies.size > 0
      ? [...opts.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
      : undefined;

    const reqHeaders: Record<string, string> = { ...opts.headers };
    if (cookieHeader) reqHeaders['cookie'] = cookieHeader;
    if (opts.body) reqHeaders['content-length'] = Buffer.byteLength(opts.body).toString();

    const timeoutMs = opts.timeoutMs ?? 8_000;

    const reqOpts: https.RequestOptions = {
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: reqHeaders,
      rejectUnauthorized: opts.rejectUnauthorized ?? false,  // UniFi uses self-signed certs
    };

    const mod = isHttps ? https : http;
    const req = mod.request(reqOpts, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        // Collect Set-Cookie into multi-value array
        const headers: Record<string, string[]> = {};
        const raw = res.rawHeaders;
        for (let i = 0; i < raw.length; i += 2) {
          const k = raw[i].toLowerCase();
          if (!headers[k]) headers[k] = [];
          headers[k].push(raw[i + 1]);
        }
        resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8'), rawHeaders: raw });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timeout ${timeoutMs}ms ${opts.method || 'GET'} ${url}`));
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function parseJson<T>(body: string): T | null {
  try { return JSON.parse(body) as T; } catch { return null; }
}

// ─── UniFi (DR7) — matches live lib/unifi.mjs that worked on this LXC ─────────
// Password path: POST /api/auth/login → Cookie, then
// GET /proxy/network/api/s/{site}/stat/{health,sta,device}
// API key path: UniFiHUD-style x-api-key + same network paths (and classic fallback).

let unifiCookieHeader: string | null = null;
let unifiCookieAt = 0;
let unifiLastError: string | null = null;
let unifiResolvedBase: string | null = null; // e.g. https://host/proxy/network/api/s/default
const CACHE_DIR = e('CACHE_DIR', path.join(__dirname, 'cache'));
const UNIFI_COOKIE_FILE = path.join(CACHE_DIR, 'unifi-session.json');
const UNIFI_COOKIE_TTL_MS = 8 * 60 * 60_000; // 8h disk reuse (rememberMe login)

function unifiRoot(): string {
  return UNIFI_URL.replace(/\/$/, '');
}

function num(v: unknown, d = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : d;
}

function loadUnifiCookieFromDisk(): void {
  try {
    if (!fs.existsSync(UNIFI_COOKIE_FILE)) return;
    const j = parseJson<{ cookie?: string; at?: number }>(fs.readFileSync(UNIFI_COOKIE_FILE, 'utf8'));
    if (j?.cookie && j.at && Date.now() - j.at < UNIFI_COOKIE_TTL_MS) {
      unifiCookieHeader = j.cookie;
      unifiCookieAt = j.at;
    }
  } catch { /* ignore */ }
}

function saveUnifiCookieToDisk(cookie: string, at: number): void {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(UNIFI_COOKIE_FILE, JSON.stringify({ cookie, at }), 'utf8');
  } catch { /* ignore */ }
}

loadUnifiCookieFromDisk();

/** Session login — same contract as /opt/havenlab-broker/lib/unifi.mjs */
async function unifiLogin(): Promise<string> {
  if (!UNIFI_USER || !UNIFI_PASS) throw new Error('UNIFI_USER/UNIFI_PASS required');

  // Memory cookie still fresh
  if (unifiCookieHeader && Date.now() - unifiCookieAt < 30 * 60_000) {
    return unifiCookieHeader;
  }
  // Disk cookie (survives broker restart — avoids UniFi login rate limits)
  if (!unifiCookieHeader) loadUnifiCookieFromDisk();
  if (unifiCookieHeader && Date.now() - unifiCookieAt < UNIFI_COOKIE_TTL_MS) {
    return unifiCookieHeader;
  }

  const payload = JSON.stringify({
    username: UNIFI_USER,
    password: UNIFI_PASS,
    rememberMe: true,
  });

  const res = await rawFetch(unifiRoot() + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    timeoutMs: 12_000,
  });

  if (res.status === 429) {
    throw new Error(
      'UniFi login rate-limited (429). Wait ~15-60 min, or set UNIFI_API_KEY in /opt/havenlab-broker/.env (preferred). Do not restart broker repeatedly.',
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`UniFi login HTTP ${res.status}: ${res.body.slice(0, 160)}`);
  }
  if (res.body.includes('"rc":"error"')) {
    throw new Error(`UniFi login error: ${res.body.slice(0, 160)}`);
  }

  const setCookie = res.headers['set-cookie'] ?? [];
  const cookie = setCookie.map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('UniFi login returned no cookie');

  unifiCookieHeader = cookie;
  unifiCookieAt = Date.now();
  saveUnifiCookieToDisk(cookie, unifiCookieAt);
  unifiLastError = null;
  return cookie;
}

function networkBases(site: string): string[] {
  const root = unifiRoot();
  if (UNIFI_PREFIX_FORCED) {
    const p = UNIFI_API_PREFIX_ENV;
    return [`${root}${p}/api/s/${site}`];
  }
  // Working LXC broker used proxy/network first (UniFi OS on UDR7)
  return [
    `${root}/proxy/network/api/s/${site}`,
    `${root}/api/s/${site}`,
  ];
}

async function unifiGetJson(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; json: unknown; body: string }> {
  const res = await rawFetch(url, { headers, timeoutMs: 12_000 });
  return { status: res.status, json: parseJson(res.body), body: res.body };
}

// ─── /api/dr7 ─────────────────────────────────────────────────────────────────
// Matches src/api.ts Dr7 + live lib/unifi.mjs field mapping
interface Dr7Data {
  wan: { status: string; down_mbps: number; up_mbps: number; latency_ms: number | null; ip: string | null; port: string };
  clients: { total: number; wired: number; wireless: number };
  radios: Array<{ band: string; clients: number; util_pct: number }>;
  gateway: { cpu_pct: number | null; mem_pct: number | null; temp_c: number | null; uptime_days: number | null };
  poe: { used_w: number; max_w: number };
}

let dr7Cache: Envelope<Dr7Data> | null = null;

async function fetchDr7(force = false): Promise<Envelope<Dr7Data>> {
  if (!UNIFI_URL) return fail('UNIFI_URL/UNIFI_HOST not set');
  if (!UNIFI_API_KEY && !(UNIFI_USER && UNIFI_PASS)) {
    return fail('Set UNIFI_API_KEY or UNIFI_USER/UNIFI_PASS');
  }

  try {
    if (force) {
      unifiCookieHeader = null;
      unifiCookieAt = 0;
      unifiResolvedBase = null;
    }

    const site = UNIFI_SITE || 'default';
    const headers: Record<string, string> = { Accept: 'application/json' };

    if (UNIFI_API_KEY) {
      headers['X-API-KEY'] = UNIFI_API_KEY;
    } else {
      const cookie = await unifiLogin();
      headers['Cookie'] = cookie;
    }

    // Prefer cached base that already worked this process
    const bases = unifiResolvedBase
      ? [unifiResolvedBase]
      : networkBases(site);

    let health: Array<Record<string, unknown>> = [];
    let sta: Array<Record<string, unknown>> = [];
    let devices: Array<Record<string, unknown>> = [];
    let usedBase = '';
    let lastErr = '';

    for (const base of bases) {
      try {
        const hRes = await unifiGetJson(`${base}/stat/health`, headers);
        if (hRes.status === 401 || hRes.status === 403) {
          // force re-login once
          unifiCookieHeader = null;
          if (!UNIFI_API_KEY) {
            headers['Cookie'] = await unifiLogin();
          }
          const retry = await unifiGetJson(`${base}/stat/health`, headers);
          if (retry.status !== 200) {
            lastErr = `UniFi HTTP ${retry.status} on ${base}/stat/health: ${retry.body.slice(0, 120)}`;
            continue;
          }
          health = (retry.json as { data?: Array<Record<string, unknown>> })?.data ?? [];
        } else if (hRes.status !== 200) {
          lastErr = `UniFi HTTP ${hRes.status} on ${base}/stat/health: ${hRes.body.slice(0, 120)}`;
          continue;
        } else {
          health = (hRes.json as { data?: Array<Record<string, unknown>> })?.data ?? [];
        }

        const [sRes, dRes] = await Promise.all([
          unifiGetJson(`${base}/stat/sta`, headers),
          unifiGetJson(`${base}/stat/device`, headers),
        ]);
        if (sRes.status !== 200 || dRes.status !== 200) {
          lastErr = `UniFi sta=${sRes.status} device=${dRes.status} on ${base}`;
          continue;
        }
        sta = (sRes.json as { data?: Array<Record<string, unknown>> })?.data ?? [];
        devices = (dRes.json as { data?: Array<Record<string, unknown>> })?.data ?? [];
        usedBase = base;
        unifiResolvedBase = base;
        break;
      } catch (err) {
        lastErr = String(err);
      }
    }

    if (!usedBase) {
      unifiLastError = lastErr || 'UniFi network API unreachable';
      if (dr7Cache?.data) return { ...stale(dr7Cache.data), error: unifiLastError };
      return fail(unifiLastError);
    }

    // --- WAN throughput: same source as UniFiHUD GetWanRatesAsync ---
    // Prefer gateway from stat/device + uplink['rx_bytes-r'|'tx_bytes-r'] (bytes/sec → Mbps).
    // stat/health is only used for status / wan_ip / latency (not primary rates).
    const wanH = (health.find((h) => h.subsystem === 'wan') || {}) as Record<string, unknown>;

    // UniFiHUD order: is_gateway → type ugw|udm → model UDR|UDM|UDW
    const gw = (devices.find((d) => d.is_gateway)
      || devices.find((d) => d.type === 'ugw' || d.type === 'udm')
      || devices.find((d) => /UDR|UDM|UDW/i.test(String(d.model || '')))
      || devices.find((d) => /UDR|UDM|gateway/i.test(String(d.model || d.type || '')))
      || devices[0]
      || {}) as Record<string, unknown>;

    const uplink = (gw.uplink || {}) as Record<string, unknown>;
    const rxRate = num(uplink['rx_bytes-r']); // bytes/sec (download on WAN)
    const txRate = num(uplink['tx_bytes-r']); // bytes/sec (upload on WAN)
    // Exact UniFiHUD formula: rate * 8 / 1_000_000
    let downMbps = rxRate * 8 / 1_000_000;
    let upMbps = txRate * 8 / 1_000_000;

    // Fallback only if uplink rates missing entirely (HUD would return null)
    if (rxRate === 0 && txRate === 0) {
      const hRx = num(wanH['rx_bytes-r']);
      const hTx = num(wanH['tx_bytes-r']);
      if (hRx > 0 || hTx > 0) {
        downMbps = hRx * 8 / 1_000_000;
        upMbps = hTx * 8 / 1_000_000;
      }
    }
    downMbps = +downMbps.toFixed(2);
    upMbps = +upMbps.toFixed(2);

    const wanStatus =
      wanH.status === 'ok' || wanH['wan_ip'] || uplink.ip
        ? 'up'
        : (wanH.status ? 'down' : (downMbps > 0 || upMbps > 0 || Object.keys(uplink).length > 0 ? 'up' : 'unknown'));

    const wired = sta.filter((s) => s.is_wired).length;
    const wireless = sta.length - wired;

    const bandLabel: Record<string, string> = { ng: '2.4', na: '5', '6e': '6', '6g': '6' };
    const radioStats = (gw.radio_table_stats as Array<Record<string, unknown>> | undefined) || [];
    let radios = radioStats.map((r) => ({
      band: bandLabel[String(r.radio)] || String(r.radio || '?'),
      clients: num(r.num_sta),
      util_pct: num(r['cu_total'] ?? r.channel_util ?? r.tx_retries, 0),
    }));
    if (!radios.length) {
      // fallback: count by radio field on stations
      const c6 = sta.filter((s) => !s.is_wired && (s.radio === '6e' || s.radio === '6g')).length;
      const c5 = sta.filter((s) => !s.is_wired && (s.radio === 'na' || s.radio === '5g')).length;
      const c24 = sta.filter((s) => !s.is_wired && (s.radio === 'ng' || s.radio === '2g')).length;
      radios = [
        { band: '6', clients: c6, util_pct: 0 },
        { band: '5', clients: c5, util_pct: 0 },
        { band: '2.4', clients: c24, util_pct: 0 },
      ];
    }

    // UniFi uses hyphenated system-stats on many firmwares
    const ss = (gw['system-stats'] || gw.system_stats || {}) as Record<string, unknown>;
    const temps = gw.temperatures as Array<{ name?: string; value?: number }> | undefined;
    const tempC = num(temps?.[0]?.value, NaN);
    const cpuRaw = ss.cpu;
    const memRaw = ss.mem;

    const data: Dr7Data = {
      wan: {
        status: String(wanStatus),
        down_mbps: Math.max(0, downMbps),
        up_mbps: Math.max(0, upMbps),
        latency_ms: wanH.latency != null ? num(wanH.latency, 0) : null,
        ip: (wanH['wan_ip'] as string) || (uplink.ip as string) || null,
        port: uplink.port_idx != null ? `port ${uplink.port_idx}` : '10G SFP+',
      },
      clients: { total: sta.length, wired, wireless },
      radios,
      gateway: {
        cpu_pct: cpuRaw != null && cpuRaw !== '' ? num(parseFloat(String(cpuRaw)), 0) : null,
        mem_pct: memRaw != null && memRaw !== '' ? num(parseFloat(String(memRaw)), 0) : null,
        temp_c: Number.isFinite(tempC) ? tempC : null,
        uptime_days: gw.uptime != null ? Math.floor(num(gw.uptime) / 86400) : null,
      },
      poe: { used_w: num(gw.total_used_power, 0), max_w: 15.4 },
    };

    unifiLastError = null;
    dr7Cache = ok(data);
    return dr7Cache;
  } catch (err) {
    unifiLastError = String(err);
    if (dr7Cache?.data) return { ...stale(dr7Cache.data), error: unifiLastError };
    return fail(unifiLastError);
  }
}

// ─── /api/repos ───────────────────────────────────────────────────────────────
interface GHRepo {
  name: string; full_name: string; description: string | null; html_url: string;
  language: string | null; pushed_at: string; stargazers_count: number;
  private: boolean; fork: boolean; archived: boolean; open_issues_count: number;
  default_branch?: string;
}
interface RepoOut {
  name: string; full_name: string; description: string | null; html_url: string; language: string | null;
  pushed_at: string; stars: number; private: boolean; fork: boolean; archived: boolean;
  open_prs: number; open_issues: number;
  /** Relative broker path when assets/icon.png (or icon.png) exists on the default branch */
  icon_url: string | null;
}
let reposCache: Envelope<RepoOut[]> | null = null;

// In-memory icon bytes (private repos need the PAT; browser <img> can't send it)
const ICON_TTL_MS = 60 * 60 * 1000;
const iconCache = new Map<string, { status: number; body?: Buffer; type?: string; ts: number }>();
const ICON_PATHS = ['assets/icon.png', 'icon.png', 'assets/icon.jpg', 'assets/logo.png'];

const GH_HEADERS = (token: string) => ({
  authorization: `Bearer ${token}`,
  'user-agent': 'haven-lab-broker/1.0',
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
});

/** Count open items via Link last-page or body length (per_page=1). */
function countFromListResponse(res: { headers: Record<string, string[]>; body: string }): number {
  const hdr = res.headers['link']?.[0] ?? '';
  const lastMatch = hdr.match(/[?&]page=(\d+)>;\s*rel="last"/);
  if (lastMatch) return parseInt(lastMatch[1], 10);
  const arr = parseJson<unknown[]>(res.body) ?? [];
  return arr.length;
}

async function fetchRepos(force = false): Promise<Envelope<RepoOut[]>> {
  if (!GH_TOKEN_RO) return fail('GITHUB_TOKEN (or GITHUB_RO_TOKEN) not set');

  // Return warm cache unless forced (UI refresh button passes ?refresh=1)
  if (!force && reposCache?.ok && reposCache.data && reposCache.ts && (Date.now() - reposCache.ts) < 30_000) {
    return reposCache;
  }
  if (force) {
    // Icon files may have changed with a push — drop byte cache so next /api/repo-icon is fresh
    iconCache.clear();
  }

  try {
    const hdr = GH_HEADERS(GH_TOKEN_RO);
    // Paginate up to 3 pages (300 repos) — sort=pushed matches "Recent" UI mode
    const all: GHRepo[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await rawFetch(
        `https://api.github.com/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,organization_member,collaborator`,
        { headers: hdr },
      );
      if (res.status !== 200) throw new Error(`GitHub HTTP ${res.status}: ${res.body.slice(0, 120)}`);
      const batch = parseJson<GHRepo[]>(res.body) ?? [];
      all.push(...batch);
      if (batch.length < 100) break;
    }
    const active = all.filter(r => !r.archived);

    // Open PRs per repo (best-effort). Use full_name so org repos work (not GH_USER/name).
    const prCounts = await Promise.all(active.map(async (r) => {
      try {
        const pr = await rawFetch(
          `https://api.github.com/repos/${r.full_name}/pulls?state=open&per_page=1`,
          { headers: hdr },
        );
        if (pr.status !== 200) return 0;
        return countFromListResponse(pr);
      } catch { return 0; }
    }));

    // Probe for assets/icon.png (etc.) in parallel — private-safe via Contents API
    const hasIcon = await Promise.all(active.map(async (r) => {
      try {
        return await repoHasIconFile(r.full_name, hdr);
      } catch { return false; }
    }));

    // GitHub open_issues_count includes PRs — subtract so UI "issues" is issues-only
    const out: RepoOut[] = active.map((r, i) => {
      const openPrs = prCounts[i];
      const issuesOnly = Math.max(0, (r.open_issues_count ?? 0) - openPrs);
      return {
        name: r.name,
        full_name: r.full_name,
        description: r.description,
        html_url: r.html_url,
        language: r.language,
        pushed_at: r.pushed_at,
        stars: r.stargazers_count,
        private: r.private,
        fork: r.fork,
        archived: r.archived,
        open_prs: openPrs,
        open_issues: issuesOnly,
        icon_url: hasIcon[i] ? `/api/repo-icon/${r.full_name}` : null,
      };
    });

    // Stable A–Z helper: leave order as pushed from API; UI sorts client-side
    reposCache = ok(out);
    return reposCache;
  } catch (err) {
    if (reposCache?.data) return { ...stale(reposCache.data), error: String(err) };
    return fail(String(err));
  }
}

/** True if any known icon path exists on the repo default branch. */
async function repoHasIconFile(fullName: string, hdr: Record<string, string>): Promise<boolean> {
  for (const filePath of ICON_PATHS) {
    const res = await rawFetch(
      `https://api.github.com/repos/${fullName}/contents/${filePath}`,
      { headers: hdr },
    );
    if (res.status === 200) return true;
    if (res.status !== 404) break; // auth / rate limit — stop probing this repo
  }
  return false;
}

/**
 * Fetch icon bytes for owner/repo (uses GITHUB_TOKEN so private repos work).
 * Cached in memory; 404s cached too so the letter fallback stays cheap.
 */
async function fetchRepoIconBytes(owner: string, repo: string): Promise<{ status: number; body?: Buffer; type?: string }> {
  const key = `${owner}/${repo}`.toLowerCase();
  const cached = iconCache.get(key);
  if (cached && Date.now() - cached.ts < ICON_TTL_MS) {
    return { status: cached.status, body: cached.body, type: cached.type };
  }
  if (!GH_TOKEN_RO) {
    iconCache.set(key, { status: 503, ts: Date.now() });
    return { status: 503 };
  }
  const hdr = GH_HEADERS(GH_TOKEN_RO);
  const fullName = `${owner}/${repo}`;
  for (const filePath of ICON_PATHS) {
    try {
      const res = await rawFetch(
        `https://api.github.com/repos/${fullName}/contents/${filePath}`,
        { headers: hdr },
      );
      if (res.status !== 200) continue;
      const j = parseJson<{ content?: string; encoding?: string; name?: string }>(res.body);
      if (!j?.content || j.encoding !== 'base64') continue;
      const buf = Buffer.from(j.content.replace(/\n/g, ''), 'base64');
      const lower = (j.name || filePath).toLowerCase();
      const type = lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg'
        : lower.endsWith('.svg') ? 'image/svg+xml'
        : lower.endsWith('.webp') ? 'image/webp'
        : 'image/png';
      iconCache.set(key, { status: 200, body: buf, type, ts: Date.now() });
      return { status: 200, body: buf, type };
    } catch { /* try next path */ }
  }
  iconCache.set(key, { status: 404, ts: Date.now() });
  return { status: 404 };
}

// ─── /api/issues ──────────────────────────────────────────────────────────────
// Open issues across the authenticated user's repos (not PRs).
interface IssueOut {
  id: number;
  number: number;
  title: string;
  html_url: string;
  repo: string;
  private_repo: boolean;
  updated_at: string;
  labels: string[];
}
let issuesCache: Envelope<IssueOut[]> | null = null;

async function fetchIssues(force = false): Promise<Envelope<IssueOut[]>> {
  if (!GH_TOKEN_RO) return fail('GITHUB_TOKEN (or GITHUB_RO_TOKEN) not set');
  if (!force && issuesCache?.ok && issuesCache.data && issuesCache.ts && (Date.now() - issuesCache.ts) < 30_000) {
    return issuesCache;
  }

  try {
    const hdr = GH_HEADERS(GH_TOKEN_RO);
    // Open issues only (exclude PRs). user: covers owned repos including private with RO token.
    const q = encodeURIComponent(`is:open is:issue user:${GH_USER}`);
    const all: IssueOut[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await rawFetch(
        `https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=50&page=${page}`,
        { headers: hdr },
      );
      if (res.status !== 200) throw new Error(`GitHub issues HTTP ${res.status}: ${res.body.slice(0, 160)}`);
      const body = parseJson<{ items?: Array<Record<string, unknown>>; incomplete_results?: boolean }>(res.body);
      const items = body?.items ?? [];
      for (const it of items) {
        const html = String(it.html_url || '');
        // https://github.com/owner/repo/issues/N
        const m = html.match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/i);
        const repo = m ? m[1] : String(it.repository_url || '').replace(/.*\/repos\//, '');
        const labels = Array.isArray(it.labels)
          ? (it.labels as Array<{ name?: string }>).map((l) => l.name || '').filter(Boolean)
          : [];
        all.push({
          id: num(it.id),
          number: num(it.number),
          title: String(it.title || ''),
          html_url: html,
          repo,
          private_repo: false, // search payload does not always include; filled below if possible
          updated_at: String(it.updated_at || ''),
          labels,
        });
      }
      if (items.length < 50) break;
    }

    // Mark private using repos cache when available
    const priv = new Set((reposCache?.data || []).filter((r) => r.private).map((r) => {
      try {
        const u = new URL(r.html_url);
        return u.pathname.replace(/^\//, '').toLowerCase();
      } catch { return r.name.toLowerCase(); }
    }));
    for (const iss of all) {
      if (priv.has(iss.repo.toLowerCase())) iss.private_repo = true;
    }

    issuesCache = ok(all);
    return issuesCache;
  } catch (err) {
    if (issuesCache?.data) return { ...stale(issuesCache.data), error: String(err) };
    return fail(String(err));
  }
}

// ─── /api/proxmox ─────────────────────────────────────────────────────────────
let pxCache: Envelope<object> | null = null;

async function fetchProxmox(): Promise<Envelope<object>> {
  if (!PX_TOKEN) return fail('PROXMOX_TOKEN or PROXMOX_TOKENID+PROXMOX_SECRET not set');
  try {
    // Proxmox API token auth (same shape as old havenlab-broker .env)
    const headers = {
      authorization: PX_TOKEN.startsWith('PVEAPIToken=') ? PX_TOKEN : `PVEAPIToken=${PX_TOKEN}`,
      'content-type': 'application/json',
    };
    const [nodeRes, lxcRes, vmRes] = await Promise.all([
      rawFetch(`${PX_URL}/api2/json/nodes/${PX_NODE}/status`, { headers, timeoutMs: 6_000 }),
      rawFetch(`${PX_URL}/api2/json/nodes/${PX_NODE}/lxc`,    { headers, timeoutMs: 6_000 }),
      rawFetch(`${PX_URL}/api2/json/nodes/${PX_NODE}/qemu`,   { headers, timeoutMs: 6_000 }),
    ]);
    if (nodeRes.status !== 200) {
      const err = `Proxmox HTTP ${nodeRes.status}: ${nodeRes.body.slice(0, 160)}`;
      if (pxCache?.data) return { ...stale(pxCache.data), error: err };
      return fail(err);
    }
    const ns = parseJson<{ data?: { cpu: number; memory: { used: number; total: number }; rootfs?: { used: number; total: number }; uptime?: number; thermal_state?: Array<{ name: string; temp: number }> } }>(nodeRes.body);
    const lxc = parseJson<{ data?: Array<{ status: string }> }>(lxcRes.body);
    const vm  = parseJson<{ data?: Array<{ status: string }> }>(vmRes.body);

    if (!ns?.data) {
      if (pxCache?.data) return { ...stale(pxCache.data), error: 'Proxmox unreachable' };
      return fail('Proxmox node status empty');
    }

    const nd = ns.data;
    const cpuPct = Math.round(nd.cpu * 100);
    const memPct = Math.round((nd.memory.used / nd.memory.total) * 100);
    const lxcUp  = (lxc?.data ?? []).filter(c => c.status === 'running').length;
    const lxcTotal = (lxc?.data ?? []).length;
    const vmUp   = (vm?.data ?? []).filter(c => c.status === 'running').length;
    const vmTotal = (vm?.data ?? []).length;
    const uptimeDays = nd.uptime != null ? Math.floor(nd.uptime / 86400) : null;
    const tempEntry = nd.thermal_state?.find(t => /cpu|package|core 0/i.test(t.name));
    const tempC = tempEntry ? Math.round(tempEntry.temp) : null;

    const data = { node: PX_NODE, cpu_pct: cpuPct, mem_pct: memPct, temp_c: tempC, lxc_up: lxcUp, lxc_total: lxcTotal, vm_up: vmUp, vm_total: vmTotal, uptime_days: uptimeDays };
    pxCache = ok(data);
    return pxCache;
  } catch (err) {
    if (pxCache) return { ...stale(pxCache.data!), error: String(err) };
    return fail(String(err));
  }
}

// ─── /api/adguard ─────────────────────────────────────────────────────────────
let agCache: Envelope<object> | null = null;

async function fetchAdguard(): Promise<Envelope<object>> {
  if (!AG_PASS) return fail('ADGUARD_PASS not set');
  try {
    const basic = Buffer.from(`${AG_USER}:${AG_PASS}`).toString('base64');
    const headers = { authorization: `Basic ${basic}` };
    // Prefer env URL; also try flipping http/https if the first scheme times out / fails
    const bases = [AG_URL];
    try {
      const u = new URL(AG_URL);
      u.protocol = u.protocol === 'https:' ? 'http:' : 'https:';
      bases.push(u.toString().replace(/\/$/, ''));
    } catch { /* ignore */ }

    let statsRes: Awaited<ReturnType<typeof rawFetch>> | null = null;
    let statusRes: Awaited<ReturnType<typeof rawFetch>> | null = null;
    let workingBase = '';
    let lastErr = '';

    for (const base of bases) {
      try {
        const res = await rawFetch(`${base}/control/stats`, {
          headers,
          timeoutMs: 5_000,
        });
        if (res.status === 200) {
          statsRes = res;
          workingBase = base;
          break;
        }
        lastErr = `AdGuard stats HTTP ${res.status} from ${base}`;
      } catch (err) {
        lastErr = String(err);
      }
    }

    if (!statsRes || statsRes.status !== 200 || !workingBase) {
      throw new Error(lastErr || `AdGuard failed from ${AG_URL}`);
    }

    // GET /control/status — ServerStatus.protection_enabled + protection_disabled_duration (ms)
    // Never invent enabled: status failure leaves protection fields null (unknown).
    try {
      const res = await rawFetch(`${workingBase}/control/status`, {
        headers,
        timeoutMs: 5_000,
      });
      if (res.status === 200) statusRes = res;
      else lastErr = `AdGuard status HTTP ${res.status} from ${workingBase}`;
    } catch (err) {
      lastErr = String(err);
      statusRes = null;
    }

    const j = parseJson<{
      num_dns_queries?: number;
      num_blocked_filtering?: number;
      num_replaced_safebrowsing?: number;
      // some versions nest under different keys
      dns_queries?: number;
      blocked_filtering?: number;
    }>(statsRes.body);
    if (!j) throw new Error('AdGuard empty stats response');
    const queries = j.num_dns_queries ?? j.dns_queries ?? 0;
    const blocked = j.num_blocked_filtering ?? j.blocked_filtering ?? 0;

    let protection_enabled: boolean | null = null;
    let protection_disabled_duration_ms: number | null = null;
    let running: boolean | null = null;
    if (statusRes?.status === 200) {
      const st = parseJson<{
        protection_enabled?: boolean;
        protection_disabled_duration?: number;
        running?: boolean;
      }>(statusRes.body);
      if (st && typeof st.protection_enabled === 'boolean') {
        protection_enabled = st.protection_enabled;
        protection_disabled_duration_ms =
          typeof st.protection_disabled_duration === 'number'
            ? st.protection_disabled_duration
            : null;
        running = typeof st.running === 'boolean' ? st.running : null;
      }
      // malformed status body -> leave nulls (unknown), keep stats
    }

    const data = {
      queries,
      blocked,
      blocked_pct: queries > 0 ? Math.round(blocked / queries * 1000) / 10 : 0,
      protection_enabled,
      protection_disabled_duration_ms,
      running,
    };
    agCache = ok(data);
    // Surface status-only failure without pretending protection is known
    if (protection_enabled === null && lastErr) {
      return { ...agCache, error: lastErr };
    }
    return agCache;
  } catch (err) {
    if (agCache?.data) return { ...stale(agCache.data), error: String(err) };
    return fail(String(err));
  }
}

// ─── /api/status — real up/down for service tiles ────────────────────────────
// Tiles in a `svc` category (and any tile with `grafana: true`) get a state.
// Source 1: Uptime Kuma's Prometheus /metrics (KUMA_URL + KUMA_API_KEY), matched
// to a tile by monitor name or by the monitored URL's hostname.
// Source 2: for tiles with no matching monitor, the broker probes the tile URL
// itself: any HTTP answer below 500 counts as up.
// Only URLs from the on-disk config.json are probed, never client input.

type TileState = 'up' | 'down' | 'pending' | 'maintenance' | 'unknown';
interface TileStatus {
  state: TileState;
  source: 'kuma' | 'probe';
  ms: number | null;
  /** Recent response times (ms), oldest first, for the tile sparkline. */
  history: number[];
  detail?: string;
}
interface KumaMonitor { name: string; url: string; hostname: string; port: string; state: TileState; ms: number | null; }

const STATUS_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 4_000;
const HISTORY_LEN = 24;
let statusCache: Envelope<Record<string, TileStatus>> | null = null;
let statusInflight: Promise<Envelope<Record<string, TileStatus>>> | null = null;
const latencyHistory = new Map<string, number[]>();

function statusTargets(): Array<{ name: string; url: string }> {
  const cfg = parseJson<{ categories?: Array<{ name?: string; svc?: boolean; apps?: Array<{ name?: string; url?: string; grafana?: boolean }> }> }>(
    fs.readFileSync(CONFIG_PATH, 'utf8'),
  );
  const out = new Map<string, { name: string; url: string }>();
  for (const cat of cfg?.categories ?? []) {
    for (const app of cat.apps ?? []) {
      if (!app.url || !/^https?:\/\//i.test(app.url)) continue;
      if (cat.svc || app.grafana) out.set(app.url, { name: app.name ?? app.url, url: app.url });
    }
  }
  return [...out.values()];
}

/** Parse `metric{a="b",...} value` lines; label order varies by Kuma version. */
function parseKumaMetrics(text: string): KumaMonitor[] {
  const byKey = new Map<string, KumaMonitor>();
  const line = /^(monitor_status|monitor_response_time)\{([^}]*)\}\s+(-?[\d.eE+]+)/;
  for (const raw of text.split('\n')) {
    const m = raw.match(line);
    if (!m) continue;
    const labels: Record<string, string> = {};
    for (const l of m[2].matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[l[1]] = l[2].replace(/\\(.)/g, '$1');
    const name = labels.monitor_name ?? '';
    const url = labels.monitor_url && labels.monitor_url !== 'null' ? labels.monitor_url : '';
    const hostname = labels.monitor_hostname && labels.monitor_hostname !== 'null' ? labels.monitor_hostname : '';
    const port = labels.monitor_port && labels.monitor_port !== 'null' ? labels.monitor_port : '';
    const key = `${name}\u0000${url}\u0000${hostname}\u0000${port}`;
    const mon = byKey.get(key) ?? { name, url, hostname, port, state: 'unknown' as TileState, ms: null };
    const v = Number(m[3]);
    if (m[1] === 'monitor_status') {
      mon.state = v === 1 ? 'up' : v === 0 ? 'down' : v === 2 ? 'pending' : v === 3 ? 'maintenance' : 'unknown';
    } else if (v >= 0) {
      mon.ms = Math.round(v);
    }
    byKey.set(key, mon);
  }
  return [...byKey.values()];
}

async function fetchKumaMonitors(): Promise<KumaMonitor[] | null> {
  if (!KUMA_URL) return null;
  const headers: Record<string, string> = {};
  if (KUMA_API_KEY) headers.authorization = 'Basic ' + Buffer.from(':' + KUMA_API_KEY).toString('base64');
  const res = await rawFetch(`${KUMA_URL}/metrics`, { headers, timeoutMs: 5_000 });
  if (res.status !== 200) throw new Error(`Uptime Kuma /metrics HTTP ${res.status}`);
  return parseKumaMetrics(res.body);
}

/** hostname:port with the scheme's default port filled in, so pve:8006 and pbs:8007 stay apart. */
function hostPort(u: string): string | null {
  try {
    const x = new URL(u);
    return `${x.hostname.toLowerCase()}:${x.port || (x.protocol === 'https:' ? '443' : '80')}`;
  } catch { return null; }
}

// Match by monitor name, then by the monitored URL's host:port, then by a TCP
// port monitor on the same host:port. Ping monitors only say the machine is up,
// so they never stand in for a service.
function matchMonitor(t: { name: string; url: string }, mons: KumaMonitor[]): KumaMonitor | undefined {
  const name = t.name.trim().toLowerCase();
  const hp = hostPort(t.url);
  return mons.find((m) => m.name.trim().toLowerCase() === name)
    ?? (hp ? mons.find((m) => m.url && hostPort(m.url) === hp) : undefined)
    ?? (hp ? mons.find((m) => m.hostname && m.port && `${m.hostname.toLowerCase()}:${m.port}` === hp) : undefined);
}

/** Resolve once headers arrive; the body is never read. */
function probe(url: string): Promise<{ state: TileState; ms: number | null; detail?: string }> {
  return new Promise((resolve) => {
    const started = Date.now();
    let u: URL;
    try { u = new URL(url); } catch { return resolve({ state: 'unknown', ms: null, detail: 'bad url' }); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'user-agent': 'havenlab-broker/status' },
      rejectUnauthorized: false, // LAN services mostly use self-signed certs
    }, (res) => {
      const code = res.statusCode ?? 0;
      res.destroy();
      resolve({ state: code > 0 && code < 500 ? 'up' : 'down', ms: Date.now() - started, detail: `HTTP ${code}` });
    });
    req.on('error', (err) => resolve({ state: 'down', ms: null, detail: err.message }));
    req.setTimeout(PROBE_TIMEOUT_MS, () => req.destroy(new Error(`timeout ${PROBE_TIMEOUT_MS}ms`)));
    req.end();
  });
}

function pushHistory(url: string, ms: number | null): number[] {
  const h = latencyHistory.get(url) ?? [];
  if (ms != null) h.push(ms);
  if (h.length > HISTORY_LEN) h.splice(0, h.length - HISTORY_LEN);
  latencyHistory.set(url, h);
  return [...h];
}

async function refreshStatus(): Promise<Envelope<Record<string, TileStatus>>> {
  let targets: Array<{ name: string; url: string }>;
  try { targets = statusTargets(); } catch (err) { return fail(`Could not read config.json: ${err}`); }

  let mons: KumaMonitor[] = [];
  let kumaErr: string | undefined;
  try { mons = (await fetchKumaMonitors()) ?? []; } catch (err) { kumaErr = String(err); }

  const entries = await Promise.all(targets.map(async (t): Promise<[string, TileStatus]> => {
    const mon = matchMonitor(t, mons);
    if (mon) {
      return [t.url, { state: mon.state, source: 'kuma', ms: mon.ms, history: pushHistory(t.url, mon.ms), detail: `Uptime Kuma: ${mon.name}` }];
    }
    const p = await probe(t.url);
    return [t.url, { state: p.state, source: 'probe', ms: p.ms, history: pushHistory(t.url, p.ms), detail: p.detail }];
  }));

  const env = ok(Object.fromEntries(entries));
  if (kumaErr) env.error = kumaErr; // probes still cover every tile
  statusCache = env;
  return env;
}

function fetchStatus(): Promise<Envelope<Record<string, TileStatus>>> {
  if (statusCache?.ts && Date.now() - statusCache.ts < STATUS_TTL_MS) return Promise.resolve(statusCache);
  if (!statusInflight) statusInflight = refreshStatus().finally(() => { statusInflight = null; });
  return statusInflight;
}

// ─── /api/lab — Proxmox VE, PBS and Portainer health rollup ──────────────────
// One response feeds both the homepage light (state, groups, findings) and the
// slide-over panel (hosts). Every source is optional and read-only: a source with
// no token is 'off' and its light stays grey; nothing here writes upstream.

type LabState = 'ok' | 'warn' | 'bad' | 'unknown';
type LabGroup = 'proxmox' | 'backups' | 'docker';
interface LabFinding { state: 'warn' | 'bad'; group: LabGroup; title: string; detail: string; where: string; }
interface LabStorage { name: string; pct: number; state: LabState; }
interface LabPveHost {
  kind: 'pve'; name: string; state: LabState; online: boolean;
  cpu_pct: number | null; mem_pct: number | null; uptime_days: number | null;
  lxc_up: number; lxc_total: number; vm_up: number; vm_total: number;
  storages: LabStorage[];
  /** Guests that are stopped and listed in LAB_EXPECTED_STOPPED */
  expected_stopped: string[];
}
interface LabPbsHost {
  kind: 'pbs'; name: string; state: LabState;
  datastores: LabStorage[];
  last_backup: { at: number; ok: number; failed: number; guests: number } | null;
  /** Oldest first, one per night (local day), last 7: 'ok' | 'warn' | 'bad' | 'none' */
  nights: Array<'ok' | 'warn' | 'bad' | 'none'>;
  last_verify_at: number | null;
  last_gc: { at: number; ok: boolean } | null;
}
interface LabDockerHost {
  kind: 'portainer'; name: string; state: LabState; online: boolean;
  running: number; stopped: number; healthy: number; unhealthy: number; stacks: number;
  snapshot_at: number | null;
}
type LabHost = LabPveHost | LabPbsHost | LabDockerHost;
type LabSource = 'ok' | 'off' | 'error';
interface LabHealth {
  state: LabState;
  groups: Record<LabGroup, LabState>;
  findings: LabFinding[];
  hosts: LabHost[];
  sources: Record<LabGroup, { state: LabSource; error?: string }>;
}

const _pbsHost      = e('PBS_HOST') || e('PBS_URL');
const PBS_URL       = _pbsHost ? normalizeUrl(_pbsHost, 'https', 8007) : '';
const _pbsTokenId   = e('PBS_TOKENID');
const _pbsSecret    = e('PBS_SECRET');
// PBS separates token id and secret with ':' (PVE uses '=')
const PBS_TOKEN     = _pbsTokenId && _pbsSecret ? `PBSAPIToken=${_pbsTokenId}:${_pbsSecret}` : e('PBS_TOKEN');
const _ptHost       = e('PORTAINER_HOST') || e('PORTAINER_URL');
const PORTAINER_URL = _ptHost ? normalizeUrl(_ptHost, 'https', 9443) : '';
const PORTAINER_TOKEN = e('PORTAINER_TOKEN');
/** Guest or container names (or PVE vmids) that are meant to be stopped. */
const LAB_EXPECTED_STOPPED = new Set(e('LAB_EXPECTED_STOPPED').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const LAB_STORAGE_WARN = num(Number(e('LAB_STORAGE_WARN', '80')), 80);
const LAB_STORAGE_BAD  = num(Number(e('LAB_STORAGE_BAD', '92')), 92);
const LAB_BACKUP_MAX_AGE_H = num(Number(e('LAB_BACKUP_MAX_AGE_H', '26')), 26);
const LAB_VERIFY_MAX_AGE_D = num(Number(e('LAB_VERIFY_MAX_AGE_D', '14')), 14);

const LAB_TTL_MS = 30_000;
let labCache: Envelope<LabHealth> | null = null;
let labInflight: Promise<Envelope<LabHealth>> | null = null;

const RANK: Record<LabState, number> = { ok: 0, unknown: 1, warn: 2, bad: 3 };
function worst(states: LabState[], empty: LabState = 'unknown'): LabState {
  if (!states.length) return empty;
  return states.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
}
function pctState(pct: number): 'ok' | 'warn' | 'bad' {
  return pct >= LAB_STORAGE_BAD ? 'bad' : pct >= LAB_STORAGE_WARN ? 'warn' : 'ok';
}
function pct(used: number, total: number): number {
  return total > 0 ? Math.round((used / total) * 100) : 0;
}
function expected(...names: Array<string | number | undefined>): boolean {
  return names.some(n => n != null && LAB_EXPECTED_STOPPED.has(String(n).toLowerCase()));
}
function ago(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
async function labGetJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  const res = await rawFetch(url, { headers, timeoutMs: 6_000 });
  if (res.status === 401 || res.status === 403) throw new Error(`HTTP ${res.status} (check the token and its role)`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 120)}`);
  const body = parseJson<T>(res.body);
  if (body == null) throw new Error('not JSON');
  return body;
}

// Proxmox VE: one call to /cluster/resources covers nodes, guests and storage.
async function labProxmox(findings: LabFinding[]): Promise<LabPveHost[]> {
  const headers = { authorization: PX_TOKEN.startsWith('PVEAPIToken=') ? PX_TOKEN : `PVEAPIToken=${PX_TOKEN}` };
  type Res = { type: string; node?: string; status?: string; name?: string; vmid?: number; template?: number;
    cpu?: number; mem?: number; maxmem?: number; uptime?: number; storage?: string; disk?: number; maxdisk?: number; shared?: number };
  const body = await labGetJson<{ data?: Res[] }>(`${PX_URL}/api2/json/cluster/resources`, headers);
  const all = body.data ?? [];
  const nodes = all.filter(r => r.type === 'node');
  const seenShared = new Set<string>();
  return nodes.map((n): LabPveHost => {
    const name = n.node ?? '?';
    const online = n.status === 'online';
    const guests = all.filter(r => (r.type === 'lxc' || r.type === 'qemu') && r.node === name && !r.template);
    const lxc = guests.filter(g => g.type === 'lxc');
    const vm = guests.filter(g => g.type === 'qemu');
    const expectedStopped: string[] = [];
    for (const g of guests) {
      if (g.status === 'running') continue;
      const label = `${g.type === 'lxc' ? 'CT' : 'VM'} ${g.vmid} ${g.name ?? ''}`.trim();
      if (expected(g.name, g.vmid)) { expectedStopped.push(label); continue; }
      findings.push({ state: 'bad', group: 'proxmox', title: `${label} is ${g.status ?? 'not running'}`,
        detail: 'Add its name or ID to LAB_EXPECTED_STOPPED if it is meant to be off.', where: name });
    }
    const storages: LabStorage[] = [];
    for (const s of all.filter(r => r.type === 'storage' && r.node === name && r.status === 'available' && (r.maxdisk ?? 0) > 0)) {
      const id = s.storage ?? '?';
      if (s.shared) { if (seenShared.has(id)) continue; seenShared.add(id); }
      const p = pct(s.disk ?? 0, s.maxdisk ?? 0);
      const st = pctState(p);
      storages.push({ name: id, pct: p, state: st });
      if (st !== 'ok') findings.push({ state: st, group: 'proxmox', title: `${id} is ${p}% full`,
        detail: `Amber at ${LAB_STORAGE_WARN}%, red at ${LAB_STORAGE_BAD}%.`, where: name });
    }
    storages.sort((a, b) => b.pct - a.pct);
    if (!online) findings.push({ state: 'bad', group: 'proxmox', title: `Node ${name} is offline`, detail: 'Proxmox reports the node as not online.', where: name });
    const own: LabState[] = [online ? 'ok' : 'bad', ...storages.map(s => s.state)];
    if (guests.some(g => g.status !== 'running' && !expected(g.name, g.vmid))) own.push('bad');
    return {
      kind: 'pve', name, online, state: worst(own),
      cpu_pct: online && n.cpu != null ? Math.round(n.cpu * 100) : null,
      mem_pct: online && n.maxmem ? pct(n.mem ?? 0, n.maxmem) : null,
      uptime_days: online && n.uptime != null ? Math.floor(n.uptime / 86400) : null,
      lxc_up: lxc.filter(g => g.status === 'running').length, lxc_total: lxc.length,
      vm_up: vm.filter(g => g.status === 'running').length, vm_total: vm.length,
      storages, expected_stopped: expectedStopped,
    };
  });
}

/** 'tank-backup:ct/104' → 'CT 104' */
function guestLabel(workerId: string): string {
  const m = workerId.match(/(ct|vm|host)\/([^/:]+)/i);
  return m ? `${m[1].toUpperCase()} ${m[2]}` : workerId;
}

// Proxmox Backup Server: datastore usage plus the last two weeks of tasks.
async function labPbs(findings: LabFinding[]): Promise<LabPbsHost> {
  const headers = { authorization: PBS_TOKEN.startsWith('PBSAPIToken=') ? PBS_TOKEN : `PBSAPIToken=${PBS_TOKEN}` };
  const since = Math.floor(Date.now() / 1000) - 15 * 86400;
  type Task = { worker_type: string; worker_id?: string; starttime: number; endtime?: number; status?: string };
  const [usage, tasks] = await Promise.all([
    labGetJson<{ data?: Array<{ store: string; total?: number; used?: number }> }>(`${PBS_URL}/api2/json/status/datastore-usage`, headers),
    labGetJson<{ data?: Task[] }>(`${PBS_URL}/api2/json/nodes/localhost/tasks?since=${since}&limit=2000`, headers),
  ]);
  const name = new URL(PBS_URL).hostname;
  const datastores: LabStorage[] = (usage.data ?? []).filter(d => (d.total ?? 0) > 0).map(d => {
    const p = pct(d.used ?? 0, d.total ?? 0);
    const st = pctState(p);
    if (st !== 'ok') findings.push({ state: st, group: 'backups', title: `Datastore ${d.store} is ${p}% full`,
      detail: `Amber at ${LAB_STORAGE_WARN}%, red at ${LAB_STORAGE_BAD}%.`, where: name });
    return { name: d.store, pct: p, state: st };
  });

  const done = (tasks.data ?? []).filter(t => t.endtime != null && t.status != null);
  const taskState = (t: Task): 'ok' | 'warn' | 'bad' => t.status === 'OK' ? 'ok' : /^WARNINGS/.test(t.status ?? '') ? 'warn' : 'bad';
  const backups = done.filter(t => t.worker_type === 'backup').sort((a, b) => b.starttime - a.starttime);
  const now = Date.now();
  const own: LabState[] = datastores.map(d => d.state);

  // "Last run": backups that started within 3 h of the newest one (a nightly job).
  let lastBackup: LabPbsHost['last_backup'] = null;
  if (backups.length) {
    const newest = backups[0].starttime;
    const run = backups.filter(t => newest - t.starttime < 3 * 3600);
    const failedGuests = new Set(run.filter(t => taskState(t) === 'bad').map(t => t.worker_id ?? '?'));
    const guests = new Set(run.map(t => t.worker_id ?? '?'));
    lastBackup = { at: newest * 1000, ok: guests.size - failedGuests.size, failed: failedGuests.size, guests: guests.size };
    if (failedGuests.size) {
      own.push('bad');
      findings.push({ state: 'bad', group: 'backups', title: `${failedGuests.size} backup${failedGuests.size > 1 ? 's' : ''} failed`,
        detail: `${[...failedGuests].slice(0, 4).map(guestLabel).join(', ')} in the run that started ${ago(now - newest * 1000)}.`, where: name });
    }
    if (now - newest * 1000 > LAB_BACKUP_MAX_AGE_H * 3600_000) {
      own.push('warn');
      findings.push({ state: 'warn', group: 'backups', title: 'No backup lately', detail: `The last one started ${ago(now - newest * 1000)}.`, where: name });
    }
  } else {
    own.push('warn');
    findings.push({ state: 'warn', group: 'backups', title: 'No backups in the last 15 days', detail: 'PBS shows no finished backup tasks.', where: name });
  }

  const nights: LabPbsHost['nights'] = [];
  for (let i = 6; i >= 0; i--) {
    const day = new Date(now - i * 86400_000).toDateString();
    const sts = backups.filter(t => new Date(t.starttime * 1000).toDateString() === day).map(taskState);
    nights.push(sts.length ? worst(sts) as 'ok' | 'warn' | 'bad' : 'none');
  }

  const verify = done.filter(t => /^verif/.test(t.worker_type)).sort((a, b) => b.starttime - a.starttime)[0];
  const lastVerifyAt = verify ? verify.starttime * 1000 : null;
  if (!lastVerifyAt || now - lastVerifyAt > LAB_VERIFY_MAX_AGE_D * 86400_000) {
    own.push('warn');
    findings.push({ state: 'warn', group: 'backups', title: 'Backups not verified lately',
      detail: lastVerifyAt ? `Last verify ${ago(now - lastVerifyAt)}.` : `No verify job in the last 15 days.`, where: name });
  }
  const gc = done.filter(t => t.worker_type === 'garbage_collection').sort((a, b) => b.starttime - a.starttime)[0];
  if (gc && taskState(gc) === 'bad') {
    own.push('warn');
    findings.push({ state: 'warn', group: 'backups', title: 'Garbage collection failed', detail: `Last run ${ago(now - gc.starttime * 1000)}.`, where: name });
  }
  return { kind: 'pbs', name, state: worst(own, 'ok'), datastores, last_backup: lastBackup, nights,
    last_verify_at: lastVerifyAt, last_gc: gc ? { at: gc.starttime * 1000, ok: taskState(gc) !== 'bad' } : null };
}

// Portainer: environment snapshots give the counts; only when a snapshot shows
// stopped or unhealthy containers do we list containers, to name them.
async function labPortainer(findings: LabFinding[]): Promise<LabDockerHost[]> {
  const headers = { 'x-api-key': PORTAINER_TOKEN };
  type Snap = { RunningContainerCount?: number; StoppedContainerCount?: number; HealthyContainerCount?: number; UnhealthyContainerCount?: number; StackCount?: number; Time?: number };
  const eps = await labGetJson<Array<{ Id: number; Name: string; Status: number; Snapshots?: Snap[] }>>(`${PORTAINER_URL}/api/endpoints`, headers);
  return Promise.all(eps.map(async (ep): Promise<LabDockerHost> => {
    const snap = ep.Snapshots?.[ep.Snapshots.length - 1] ?? {};
    const online = ep.Status === 1;
    const own: LabState[] = [online ? 'ok' : 'bad'];
    if (!online) findings.push({ state: 'bad', group: 'docker', title: `${ep.Name} is unreachable`, detail: 'Portainer marks this environment as down.', where: ep.Name });
    if (online && ((snap.StoppedContainerCount ?? 0) > 0 || (snap.UnhealthyContainerCount ?? 0) > 0)) {
      try {
        const cs = await labGetJson<Array<{ Names?: string[]; State?: string; Status?: string }>>(
          `${PORTAINER_URL}/api/endpoints/${ep.Id}/docker/containers/json?all=1`, headers);
        for (const c of cs) {
          const cname = (c.Names?.[0] ?? '?').replace(/^\//, '');
          const status = c.Status ?? '';
          if (expected(cname)) continue;
          // Exited (0) is a finished one-shot job, not a problem
          const exit = status.match(/^Exited \((\d+)\)/);
          if (c.State === 'restarting' || (exit && exit[1] !== '0')) {
            own.push('bad');
            findings.push({ state: 'bad', group: 'docker', title: `${cname} ${c.State === 'restarting' ? 'keeps restarting' : 'has exited'}`, detail: status, where: ep.Name });
          } else if (/\(unhealthy\)/.test(status)) {
            own.push('warn');
            findings.push({ state: 'warn', group: 'docker', title: `${cname} is unhealthy`, detail: status, where: ep.Name });
          }
        }
      } catch (err) {
        // Edge agents can't always be listed live; fall back to the snapshot counts
        if ((snap.UnhealthyContainerCount ?? 0) > 0) {
          own.push('warn');
          findings.push({ state: 'warn', group: 'docker', title: `${snap.UnhealthyContainerCount} unhealthy container(s)`, detail: `Couldn't list them: ${err}`, where: ep.Name });
        }
      }
    }
    return { kind: 'portainer', name: ep.Name, online, state: worst(own),
      running: snap.RunningContainerCount ?? 0, stopped: snap.StoppedContainerCount ?? 0,
      healthy: snap.HealthyContainerCount ?? 0, unhealthy: snap.UnhealthyContainerCount ?? 0,
      stacks: snap.StackCount ?? 0, snapshot_at: snap.Time ? snap.Time * 1000 : null };
  }));
}

async function refreshLab(): Promise<Envelope<LabHealth>> {
  const findings: LabFinding[] = [];
  const sources = {} as LabHealth['sources'];
  const groups = {} as LabHealth['groups'];
  const hosts: LabHost[] = [];

  const run = async <T extends LabHost>(group: LabGroup, label: string, configured: boolean, fn: (f: LabFinding[]) => Promise<T | T[]>) => {
    if (!configured) { sources[group] = { state: 'off' }; groups[group] = 'unknown'; return; }
    const local: LabFinding[] = [];
    try {
      const out = await fn(local);
      const list = Array.isArray(out) ? out : [out];
      hosts.push(...list);
      findings.push(...local);
      sources[group] = { state: 'ok' };
      groups[group] = worst(list.map(h => h.state), 'ok');
    } catch (err) {
      sources[group] = { state: 'error', error: String(err) };
      groups[group] = 'warn';
      findings.push({ state: 'warn', group, title: `Can't reach ${label}`, detail: String(err).replace(/^Error: /, ''), where: 'broker' });
    }
  };

  // Sequential order keeps host cards stable: Proxmox nodes, PBS, then Docker
  await run('proxmox', 'Proxmox', !!PX_TOKEN, labProxmox);
  await run('backups', 'Proxmox Backup Server', !!(PBS_URL && PBS_TOKEN), labPbs);
  await run('docker', 'Portainer', !!(PORTAINER_URL && PORTAINER_TOKEN), labPortainer);

  findings.sort((a, b) => RANK[b.state] - RANK[a.state]);
  const configured = (Object.keys(sources) as LabGroup[]).filter(g => sources[g].state !== 'off');
  const state = worst(configured.map(g => groups[g]));
  labCache = ok({ state, groups, findings, hosts, sources });
  return labCache;
}

function fetchLab(force = false): Promise<Envelope<LabHealth>> {
  if (!force && labCache?.ts && Date.now() - labCache.ts < LAB_TTL_MS) return Promise.resolve(labCache);
  if (!labInflight) labInflight = refreshLab().finally(() => { labInflight = null; });
  return labInflight;
}

// ─── /api/config — save config.json locally + push to GitHub ────────────────
// Parses editConfigUrl from on-disk config. Uses GITHUB_WRITE_TOKEN (RW) for
// commits; falls back to GITHUB_TOKEN if write token unset.
//
// editConfigUrl pattern:
//   https://github.com/<owner>/<repo>/edit/<branch>/<path...>
//   https://github.com/<owner>/<repo>/blob/<branch>/<path...>  (also accepted)

function parseEditConfigUrl(editConfigUrl: string): { owner: string; repo: string; branch: string; filePath: string } | null {
  try {
    const u = new URL(editConfigUrl);
    if (u.hostname !== 'github.com') return null;
    // /owner/repo/(edit|blob)/branch/path...
    const parts = u.pathname.replace(/^\//, '').split('/');
    if (parts.length < 5) return null;
    const [owner, repo, _verb, branch, ...rest] = parts;
    return { owner, repo, branch, filePath: rest.join('/') };
  } catch { return null; }
}

async function pushConfigToGithub(newConfig: unknown): Promise<{ ok: boolean; message: string }> {
  if (!GH_TOKEN_RW) {
    return { ok: false, message: 'GITHUB_WRITE_TOKEN (or GITHUB_TOKEN) not set in broker env' };
  }

  // Read editConfigUrl from the on-disk config
  let editConfigUrl: string | undefined;
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const cfg = parseJson<{ editConfigUrl?: string }>(raw);
    editConfigUrl = cfg?.editConfigUrl;
  } catch (err) {
    return { ok: false, message: `Could not read local config.json: ${err}` };
  }

  if (!editConfigUrl) return { ok: false, message: 'editConfigUrl not set in config.json — cannot determine target repo/path' };

  const coords = parseEditConfigUrl(editConfigUrl);
  if (!coords) return { ok: false, message: `Could not parse editConfigUrl: ${editConfigUrl}` };

  const { owner, repo, branch, filePath } = coords;
  const ghHeaders = {
    ...GH_HEADERS(GH_TOKEN_RW),
    'content-type': 'application/json',
  };
  const contentsUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`;

  // Step 1: GET current file SHA (required for update)
  let sha: string;
  try {
    const getRes = await rawFetch(contentsUrl, { headers: ghHeaders });
    if (getRes.status === 404) {
      // File doesn't exist yet — create it (sha not needed)
      sha = '';
    } else if (getRes.status !== 200) {
      return { ok: false, message: `GitHub GET failed (${getRes.status}): ${getRes.body.slice(0, 200)}` };
    } else {
      const meta = parseJson<{ sha: string }>(getRes.body);
      sha = meta?.sha ?? '';
    }
  } catch (err) {
    return { ok: false, message: `GitHub GET error: ${err}` };
  }

  // Step 2: PUT new content (base64)
  const content = Buffer.from(JSON.stringify(newConfig, null, 2) + '\n').toString('base64');
  const putBody: Record<string, string> = {
    message: 'chore: update dashboard config via Haven Lab editor',
    content,
    branch,
  };
  if (sha) putBody.sha = sha;

  try {
    const putRes = await rawFetch(`https://api.github.com/repos/${owner}/${repo}/contents/${filePath}`, {
      method: 'PUT',
      headers: ghHeaders,
      body: JSON.stringify(putBody),
    });
    if (putRes.status === 200 || putRes.status === 201) {
      // Also write locally so /config.json stays in sync
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(newConfig, null, 2) + '\n', 'utf8');
      return { ok: true, message: `Saved to ${owner}/${repo}:${branch}/${filePath}` };
    }
    return { ok: false, message: `GitHub PUT failed (${putRes.status}): ${putRes.body.slice(0, 300)}` };
  } catch (err) {
    return { ok: false, message: `GitHub PUT error: ${err}` };
  }
}

// ─── static file helpers ──────────────────────────────────────────────────────
const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
};

// ─── config write guard ───────────────────────────────────────────────────────
// Saves rewrite every tile link and commit with the RW token, so they need the
// shared secret and must come from the dashboard's own origin.

function secretMatches(given: string): boolean {
  if (!CONFIG_WRITE_SECRET || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(CONFIG_WRITE_SECRET).digest();
  return crypto.timingSafeEqual(a, b);
}

function header(req: http.IncomingMessage, name: string): string {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
}

/** Browser requests must be same-origin; non-browser clients (no Origin) rely on the secret. */
function originAllowed(req: http.IncomingMessage): boolean {
  const site = header(req, 'sec-fetch-site');
  if (site === 'cross-site' || site === 'same-site') return false;
  const origin = header(req, 'origin');
  if (!origin || site === 'same-origin') return true;
  if (ALLOWED_ORIGINS.includes(origin.replace(/\/$/, ''))) return true;
  try {
    const host = new URL(origin).host;
    const fwd = header(req, 'x-forwarded-host').split(',')[0].trim();
    return host === fwd || host === header(req, 'host');
  } catch { return false; }
}

function checkConfigWrite(req: http.IncomingMessage): { status: number; message: string } | null {
  if (!CONFIG_WRITE_SECRET) {
    return { status: 403, message: 'Saving is disabled: set CONFIG_WRITE_SECRET in the broker .env and restart it' };
  }
  if (!originAllowed(req)) return { status: 403, message: 'Cross-origin save rejected' };
  if (!secretMatches(header(req, 'x-haven-secret'))) return { status: 401, message: 'Wrong or missing save secret' };
  return null;
}

// ─── HTTP server ──────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const url = req.url ?? '/';
  const pathname = url.split('?')[0];

  const json = (data: unknown, status = 200) => {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(body);
  };

  // Same-origin only: no CORS headers, so browsers refuse cross-origin preflights.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { allow: 'GET,PUT' });
    return res.end();
  }

  try {
    const q = new URL(url, 'http://localhost').searchParams;
    const force = q.get('refresh') === '1' || q.get('force') === '1';

    if (pathname === '/api/dr7')      return json(await fetchDr7(force));
    if (pathname === '/api/repos')    return json(await fetchRepos(force));
    if (pathname === '/api/issues')   return json(await fetchIssues(force));
    if (pathname === '/api/proxmox')  return json(await fetchProxmox());
    if (pathname === '/api/adguard')  return json(await fetchAdguard());
    if (pathname === '/api/status')   return json(await fetchStatus());
    if (pathname === '/api/lab')      return json(await fetchLab(force));

    // GET /api/repo-icon/:owner/:repo — private-safe icon proxy (assets/icon.png)
    const iconMatch = pathname.match(/^\/api\/repo-icon\/([^/]+)\/([^/]+)\/?$/);
    if (iconMatch && req.method === 'GET') {
      const owner = decodeURIComponent(iconMatch[1]);
      const repo = decodeURIComponent(iconMatch[2]);
      if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) {
        res.writeHead(400); return res.end();
      }
      const icon = await fetchRepoIconBytes(owner, repo);
      if (icon.status !== 200 || !icon.body) {
        res.writeHead(icon.status === 503 ? 503 : 404, { 'cache-control': 'public, max-age=300' });
        return res.end();
      }
      res.writeHead(200, {
        'content-type': icon.type || 'image/png',
        'cache-control': 'public, max-age=3600',
      });
      return res.end(icon.body);
    }

    if (pathname === '/api/health') {
      return json({
        ok: true,
        unifi: { url: UNIFI_URL, base: unifiResolvedBase, lastError: unifiLastError },
        github: { ro: !!GH_TOKEN_RO, rw: !!GH_TOKEN_RW && GH_TOKEN_RW !== GH_TOKEN_RO ? 'separate' : !!GH_TOKEN_RW },
        configWrite: !!CONFIG_WRITE_SECRET,

        kuma: { url: KUMA_URL || null, key: !!KUMA_API_KEY },
        lab: { proxmox: !!PX_TOKEN, pbs: !!(PBS_URL && PBS_TOKEN), portainer: !!(PORTAINER_URL && PORTAINER_TOKEN) },
        cache: { dr7: !!dr7Cache, repos: !!reposCache, icons: iconCache.size, status: !!statusCache, lab: !!labCache },
      });
    }

    // PUT /api/config — save edited config to disk + push to GitHub
    if (pathname === '/api/config' && req.method === 'PUT') {
      const denied = checkConfigWrite(req);
      if (denied) {
        req.resume();
        return json({ ok: false, message: denied.message }, denied.status);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      const newConfig = parseJson<unknown>(body);
      if (!newConfig) return json({ ok: false, message: 'Invalid JSON body' }, 400);
      const result = await pushConfigToGithub(newConfig);
      return json(result, result.ok ? 200 : 502);
    }

    if (pathname === '/config.json') {
      try {
        const body = fs.readFileSync(CONFIG_PATH, 'utf8');
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(body);
      } catch {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'config.json not found at ' + CONFIG_PATH }));
      }
    }

    // Static assets from dist/
    let filePath = path.join(DIST_DIR, pathname === '/' ? 'index.html' : pathname);
    if (!fs.existsSync(filePath)) filePath = path.join(DIST_DIR, 'index.html'); // SPA fallback
    const ext  = path.extname(filePath);
    const mime = MIME[ext] ?? 'application/octet-stream';
    const content = fs.readFileSync(filePath);
    res.writeHead(200, { 'content-type': mime, 'cache-control': ext === '.html' ? 'no-store' : 'public,max-age=604800' });
    res.end(content);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: String(err) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[havenlab-broker] ${HOST}:${PORT}  config=${CONFIG_PATH}`);
  console.log(`  Config saves: ${CONFIG_WRITE_SECRET ? 'enabled (secret set)' : 'DISABLED (no CONFIG_WRITE_SECRET)'}`);
  console.log(`  UniFi: ${UNIFI_URL} ${UNIFI_API_KEY ? '(API key)' : UNIFI_USER ? '(user/pass)' : '(no auth)'}`);
  console.log(`  Proxmox: ${PX_URL} node=${PX_NODE} token=${PX_TOKEN ? 'set' : 'MISSING'}`);
  console.log(`  AdGuard: ${AG_URL} user=${AG_USER} pass=${AG_PASS ? 'set' : 'MISSING'}`);
  console.log(`  Kuma:  ${KUMA_URL || '(not set — status uses probes only)'}`);
  console.log(`  Lab:   PBS ${PBS_URL && PBS_TOKEN ? PBS_URL : '(off)'} · Portainer ${PORTAINER_URL && PORTAINER_TOKEN ? PORTAINER_URL : '(off)'}`);
  console.log(`  Dist:  ${DIST_DIR}`);
});

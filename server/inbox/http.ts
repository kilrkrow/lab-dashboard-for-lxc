/**
 * Owner HTTP surface: /api/auth/* (always mounted) and /api/inbox/* (only when the inbox
 * flag is on). Session cookie + CSRF header + Origin check. No CORS headers. No DELETE or
 * PUT. Forwarded identity headers (Remote-User, X-Forwarded-User, ...) are never read.
 */
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import * as A from './actions.js';
import { AuthError, AuthStore, safeEqual } from './auth/store.js';
import { isInboxError } from './errors.js';
import type { Actor } from './policy.js';
import { computeBadge, listItems, search, type ListFilter, type View } from './query.js';
import { openStore, type Store } from './store.js';

export const COOKIE = 'inbox_sid';
export const CSRF_HEADER = 'x-inbox-csrf';
const MAX_BODY = 64 * 1024;

export interface InboxHttpOptions {
  dataDir: string | undefined;
  now?: () => number;
  ownerLabel?: string;
  allowedOrigins?: string[];
  /** Test hook: use an already-open store. */
  store?: Store;
}

type Res = ServerResponse;

function send(res: Res, status: number, body: unknown, extra: Record<string, string | string[]> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    ...extra,
  });
  res.end(data);
}
const err = (res: Res, status: number, code: string, message: string, details?: unknown, extra?: Record<string, string | string[]>) =>
  send(res, status, { error: { code, message, ...(details === undefined ? {} : { details }) } }, extra);

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function sessionCookie(token: string): string {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${7 * 86400}`;
}
const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(',')[0].trim();

/** Same-origin check for every state-changing request (Origin required; Sec-Fetch-Site if sent). */
export function originOk(req: IncomingMessage, allowed: string[] = []): boolean {
  const site = first(req.headers['sec-fetch-site']);
  if (site && site !== 'same-origin') return false;
  const origin = first(req.headers.origin);
  if (!origin || origin === 'null') return false;
  let host: string;
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
  if (allowed.map((a) => a.toLowerCase().replace(/\/$/, '')).includes(origin.toLowerCase())) return true;
  // Only the Host header counts; X-Forwarded-Host is not trusted. Behind a proxy that rewrites
  // Host, list the public origin in INBOX_ALLOWED_ORIGINS.
  return (first(req.headers.host) ?? '').toLowerCase() === host;
}

const csrfOk = (req: IncomingMessage, csrf: string) => safeEqual(first(req.headers[CSRF_HEADER]), csrf);

const isLoopback = (a: string | undefined) => !!a && (a === '::1' || /^(::ffff:)?127\./.test(a));

/**
 * Client key for login rate limits. A forwarded address is trusted only when the direct peer
 * is loopback (the local reverse proxy): the right-most X-Forwarded-For entry, then X-Real-IP.
 */
export function clientKey(req: IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? 'unknown';
  if (!isLoopback(peer)) return peer;
  const xff = req.headers['x-forwarded-for'];
  const list = (Array.isArray(xff) ? xff.join(',') : xff ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const real = first(req.headers['x-real-ip']);
  const fwd = list[list.length - 1] ?? real;
  return fwd && fwd.length <= 64 ? fwd : peer;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const ct = (req.headers['content-type'] ?? '').toLowerCase();
  if (!ct.startsWith('application/json')) throw new A_Input('content-type must be application/json');
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new A_Input('body too large');
    chunks.push(c as Buffer);
  }
  if (n === 0) return {};
  let v: unknown;
  try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new A_Input('invalid JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new A_Input('body must be a JSON object');
  return v as Record<string, unknown>;
}
class A_Input extends Error {}

const STATUS: Record<string, number> = {
  forbidden: 403, not_found: 404, bad_id: 400, stale_version: 409, invalid_state: 409,
  invalid_input: 400, conflict: 409, limit: 429,
};

export class InboxHttp {
  private store: Store | null = null;
  readonly auth: AuthStore | null;
  private readonly now: () => number;
  private readonly owner: Actor;
  constructor(private readonly opts: InboxHttpOptions) {
    this.now = opts.now ?? Date.now;
    this.owner = { kind: 'owner', name: opts.ownerLabel || 'owner' };
    this.store = opts.store ?? null;
    this.auth = opts.dataDir ? new AuthStore(opts.dataDir, this.now) : null;
  }

  enabled(): boolean {
    return !!this.opts.dataDir && fs.existsSync(path.join(this.opts.dataDir, 'inbox-enabled'));
  }

  private db() {
    if (!this.store) this.store = openStore(this.opts.dataDir!, this.now);
    return this.store.db;
  }

  /** Owner session check for other broker routes (PUT /api/config). Writes the error itself. */
  requireOwner(req: IncomingMessage, res: Res): boolean {
    const s = this.session(req);
    if (!s) { err(res, 401, 'unauthenticated', 'log in to save'); return false; }
    if (!originOk(req, this.opts.allowedOrigins)) { err(res, 403, 'bad_origin', 'cross-origin request refused'); return false; }
    if (!csrfOk(req, s.csrf)) { err(res, 403, 'csrf', 'missing or wrong CSRF header'); return false; }
    if (s.reenrol) { err(res, 403, 'reenrol_required', 'set up the authenticator again first'); return false; }
    return true;
  }

  private session(req: IncomingMessage) {
    return this.auth?.touch(cookieValue(req, COOKIE)) ?? null;
  }

  /** Returns true if the request was handled. */
  async handle(req: IncomingMessage, res: Res, pathname: string, query: URLSearchParams): Promise<boolean> {
    if (pathname.startsWith('/api/auth/')) { await this.handleAuth(req, res, pathname); return true; }
    if (pathname === '/api/inbox' || pathname.startsWith('/api/inbox/')) {
      if (!this.enabled()) { err(res, 404, 'not_found', 'not found'); return true; }
      await this.handleInbox(req, res, pathname, query);
      return true;
    }
    return false;
  }

  private async handleAuth(req: IncomingMessage, res: Res, pathname: string): Promise<void> {
    const auth = this.auth;
    const method = req.method ?? 'GET';
    if (pathname === '/api/auth/state') {
      if (method !== 'GET') return err(res, 405, 'method_not_allowed', 'GET only', undefined, { allow: 'GET' });
      if (!auth) return send(res, 200, { available: false, inbox: false });
      const st = auth.status();
      const s = this.session(req);
      return send(res, 200, {
        available: st.passcodeSet, enrolled: st.enrolled, inbox: this.enabled(),
        authenticated: !!s, reenrol: s?.reenrol ?? false, csrf: s?.csrf ?? null, setupPending: st.setupPending,
      });
    }
    const routes = ['/api/auth/login', '/api/auth/enrol/start', '/api/auth/enrol/confirm', '/api/auth/logout', '/api/auth/logout-all'];
    if (!routes.includes(pathname)) return err(res, 404, 'not_found', 'not found');
    if (method !== 'POST') return err(res, 405, 'method_not_allowed', 'POST only', undefined, { allow: 'POST' });
    if (!auth) return err(res, 404, 'not_found', 'owner login is not configured');
    if (!originOk(req, this.opts.allowedOrigins)) return err(res, 403, 'bad_origin', 'cross-origin request refused');
    let body: Record<string, unknown>;
    try { body = await readJson(req); } catch (e) { return err(res, 400, 'invalid_input', (e as Error).message); }
    const token = cookieValue(req, COOKIE);
    try {
      if (pathname === '/api/auth/login') {
        const r = await auth.login({ passcode: body.passcode, code: body.code, recovery: body.recovery, setup: body.setup }, clientKey(req));
        if (r.enrol) return send(res, 200, { enrol: r.enrol });
        return send(res, 200, { ok: true, csrf: r.session!.csrf, reenrol: r.session!.reenrol }, { 'set-cookie': sessionCookie(r.session!.sessionToken) });
      }
      if (pathname === '/api/auth/enrol/confirm') {
        const s = this.session(req);
        if (s && !csrfOk(req, s.csrf)) return err(res, 403, 'csrf', 'missing or wrong CSRF header');
        const r = auth.confirmEnrol(body.id, body.code, s ? token : undefined, clientKey(req));
        return send(res, 200, { ok: true, csrf: r.session.csrf, recoveryCodes: r.recoveryCodes }, { 'set-cookie': sessionCookie(r.session.sessionToken) });
      }
      // The rest need a session and the CSRF header.
      const s = this.session(req);
      if (!s) return err(res, 401, 'unauthenticated', 'log in first');
      if (!csrfOk(req, s.csrf)) return err(res, 403, 'csrf', 'missing or wrong CSRF header');
      if (pathname === '/api/auth/enrol/start') return send(res, 200, { enrol: auth.startReenrol(token!) });
      if (pathname === '/api/auth/logout') { auth.logout(token); return send(res, 200, { ok: true }, { 'set-cookie': clearCookie }); }
      auth.revokeSessions();
      return send(res, 200, { ok: true }, { 'set-cookie': clearCookie });
    } catch (e) {
      if (e instanceof AuthError) {
        const status = e.code === 'locked' ? 429 : e.code === 'busy' ? 503 : e.code === 'invalid_credentials' || e.code === 'unauthenticated' ? 401 : 400;
        return err(res, status, e.code, e.message, e.until ? { until: e.until } : undefined);
      }
      throw e;
    }
  }

  private async handleInbox(req: IncomingMessage, res: Res, pathname: string, q: URLSearchParams): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST') {
      return err(res, 405, 'method_not_allowed', 'inbox routes accept GET and POST only', undefined, { allow: 'GET, POST' });
    }
    const s = this.session(req);
    if (!s) return err(res, 401, 'unauthenticated', 'log in first');
    if (s.reenrol) return err(res, 403, 'reenrol_required', 'set up the authenticator again first');
    if (method === 'POST') {
      if (!originOk(req, this.opts.allowedOrigins)) return err(res, 403, 'bad_origin', 'cross-origin request refused');
      if (!csrfOk(req, s.csrf)) return err(res, 403, 'csrf', 'missing or wrong CSRF header');
    }
    const ctx: A.Ctx = { db: this.db(), now: this.now };
    const o = this.owner;
    try {
      const parts = pathname.replace(/^\/api\/inbox\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
      if (method === 'GET') {
        if (parts[0] === 'items' && parts.length === 1) return send(res, 200, this.list(ctx, q));
        if (parts[0] === 'items' && parts.length === 2) return send(res, 200, this.detail(ctx, parts[1]));
        if (parts[0] === 'search' && parts.length === 1) {
          const view = (q.get('view') ?? 'all') as View;
          return send(res, 200, search(ctx.db, (q.get('q') ?? '').slice(0, 200), ['wip', 'complete', 'all'].includes(view) ? view : 'all'));
        }
        if (parts[0] === 'badge' && parts.length === 1) return send(res, 200, computeBadge(ctx.db, this.now()));
        return err(res, 404, 'not_found', 'not found');
      }
      const b = await readJson(req);
      if (parts[0] === 'items' && parts.length === 1) return send(res, 201, { item: A.createMacro(ctx, o, { ...b, title: b.title }) });
      if (parts[0] !== 'items' || parts.length !== 3) return err(res, 404, 'not_found', 'not found');
      const [, id, action] = parts;
      const v = b.version;
      const out = (item: unknown) => send(res, 200, { item });
      switch (action) {
        case 'micros': return send(res, 201, { item: A.createMicro(ctx, o, { ...b, title: b.title, parent: id }) });
        case 'complete': return out(A.complete(ctx, o, id, v, b.cascade === undefined ? {} : { cascade: b.cascade as { openMicros: number } }));
        case 'reopen': return out(A.reopen(ctx, o, id, v));
        case 'assign': return out(A.assign(ctx, o, id, b.assignee ?? null, v));
        case 'priority': return out(A.setPriority(ctx, o, id, b.priority, v, b.reason ?? ''));
        case 'due': return out(A.setDue(ctx, o, id, b.due_at ?? null, v));
        case 'edit': return out(A.editItem(ctx, o, id, { title: b.title, description: b.description }, v));
        case 'flag': return out(A.flagReady(ctx, o, id, v));
        case 'unflag': return out(A.unflagReady(ctx, o, id, v));
        case 'notes': return send(res, 201, { id: A.addNote(ctx, o, id, b.body) });
        case 'links': return send(res, 201, { id: A.addLink(ctx, o, id, b.url, b.label ?? '') });
        case 'seen': return out(A.markSeen(ctx, o, id, 0));
        case 'snooze': {
          const d = b.days;
          if (d !== 1 && d !== 7) return err(res, 400, 'invalid_input', 'days must be 1 or 7');
          return out(A.markSeen(ctx, o, id, d));
        }
        default: return err(res, 404, 'not_found', 'not found');
      }
    } catch (e) {
      if (e instanceof A_Input) return err(res, 400, 'invalid_input', e.message);
      if (isInboxError(e)) return err(res, STATUS[e.code] ?? 400, e.code, e.message, e.details);
      throw e;
    }
  }

  private list(ctx: A.Ctx, q: URLSearchParams) {
    const now = this.now();
    const view = (['wip', 'complete', 'all'].includes(q.get('view') ?? '') ? q.get('view') : 'wip') as View;
    const f: ListFilter = { view };
    const assignee = q.get('assignee');
    if (assignee) f.assignee = assignee;
    const pr = q.get('priority');
    if (pr) f.priority = pr.split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 3);
    const project = q.get('project');
    if (project === 'none') f.project = null; else if (project) f.project = project;
    if (q.get('ready') === '1') f.ready = true;
    if (q.get('needs_planning') === '1') f.needsPlanning = true;
    let macros = listItems(ctx.db, now, f);
    // "Ready for review" also matches a macro with a flagged micro.
    const microsOf = (id: string) => listItems(ctx.db, now, { parentId: id, view: 'all' });
    if (f.ready) {
      const withFlagged = listItems(ctx.db, now, { ...f, ready: undefined }).filter((m) => microsOf(m.id).some((c) => c.ready && c.state === 'wip'));
      const ids = new Set(macros.map((m) => m.id));
      macros = [...macros, ...withFlagged.filter((m) => !ids.has(m.id))];
    }
    const agents = (ctx.db.prepare('SELECT name FROM agents ORDER BY name').all() as Array<{ name: string }>).map((a) => a.name);
    const projects = (ctx.db.prepare("SELECT DISTINCT project FROM items WHERE project IS NOT NULL AND kind = 'macro' ORDER BY project").all() as Array<{ project: string }>).map((p) => p.project);
    const links = ctx.db.prepare('SELECT item_id, url, label FROM links ORDER BY id');
    const linkMap = new Map<string, Array<{ url: string; label: string }>>();
    for (const l of links.all() as Array<{ item_id: string; url: string; label: string }>) {
      if (!linkMap.has(l.item_id)) linkMap.set(l.item_id, []);
      linkMap.get(l.item_id)!.push({ url: l.url, label: l.label });
    }
    return {
      now, view,
      items: macros.map((m) => ({ ...m, links: linkMap.get(m.id) ?? [], micros: microsOf(m.id).map((c) => ({ ...c, links: linkMap.get(c.id) ?? [] })) })),
      badge: computeBadge(ctx.db, now),
      agents, projects,
    };
  }

  private detail(ctx: A.Ctx, rawId: string) {
    const item = A.requireExact(ctx.db, rawId);
    const now = this.now();
    const micros = item.kind === 'macro' ? listItems(ctx.db, now, { parentId: item.id, view: 'all' }) : [];
    return {
      item,
      micros,
      notes: ctx.db.prepare('SELECT id, body, actor, at FROM notes WHERE item_id = ? ORDER BY id').all(item.id),
      links: ctx.db.prepare('SELECT id, url, label, actor, at FROM links WHERE item_id = ? ORDER BY id').all(item.id),
      history: ctx.db.prepare('SELECT action, from_value, to_value, actor, at FROM audit WHERE item_id = ? ORDER BY id DESC LIMIT 100').all(item.id),
    };
  }
}

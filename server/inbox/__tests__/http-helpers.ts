import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { registerAgent } from '../actions.js';
import { AuthStore } from '../auth/store.js';
import { base32Decode, totp } from '../auth/totp.js';
import { InboxHttp } from '../http.js';
import { openStore } from '../store.js';
import { OWNER, tmpDir } from './helpers.js';

export const PASS = 'test-passcode-only-for-tests';

export interface Harness {
  base: string; host: string; dir: string; clock: { t: number }; inbox: InboxHttp;
  /** One-time setup code printed by set-passcode (needed for the first enrolment). */
  setup: string;
  close(): Promise<void>;
  client(): Client;
  /** Enrols with the test passcode and returns a logged-in client plus the secret and codes. */
  enrol(): Promise<{ c: Client; secret: string; codes: string[] }>;
  code(secret: string, offsetSteps?: number): string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test replies are asserted field by field
export interface Reply { status: number; headers: http.IncomingHttpHeaders; body: any }

export class Client {
  cookie = '';
  csrf = '';
  origin: string | null;
  constructor(private base: string, origin?: string | null) { this.origin = origin === undefined ? base : origin; }
  async req(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (this.origin && method !== 'GET') h.origin = this.origin;
    if (this.csrf && method !== 'GET' && !('x-inbox-csrf' in headers)) h['x-inbox-csrf'] = this.csrf;
    if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(this.base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = r.headers.get('set-cookie');
    if (sc) { const v = sc.split(';')[0]; this.cookie = v.endsWith('=') ? '' : v; }
    const text = await r.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* text */ }
    const out: Reply = { status: r.status, headers: Object.fromEntries(r.headers.entries()), body: parsed };
    if (out.body && typeof out.body === 'object' && typeof (out.body as { csrf?: unknown }).csrf === 'string') this.csrf = (out.body as { csrf: string }).csrf;
    return out;
  }
  get(p: string, headers?: Record<string, string>) { return this.req('GET', p, undefined, headers); }
  post(p: string, body: unknown = {}, headers?: Record<string, string>) { return this.req('POST', p, body, headers); }
}

export async function startHarness(opts: { enabled?: boolean } = {}): Promise<Harness> {
  const dir = tmpDir();
  const clock = { t: Date.UTC(2026, 11, 5, 17) };
  const now = () => clock.t;
  const store = openStore(dir, now);
  for (const n of ['planner-a', 'agent-a', 'agent-b', 'agent-c']) registerAgent({ db: store.db, now }, OWNER, n);
  const setup = new AuthStore(dir, now).setPasscode(PASS)!;
  if (opts.enabled !== false) fs.writeFileSync(path.join(dir, 'inbox-enabled'), 'on');
  const inbox = new InboxHttp({ dataDir: dir, now, store });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      if (await inbox.handle(req, res, url.pathname, url.searchParams)) return;
      if (url.pathname === '/api/config' && req.method === 'PUT') {
        if (!inbox.requireOwner(req, res)) return;
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return;
      }
      res.writeHead(404); res.end();
    } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const host = `127.0.0.1:${port}`;
  const base = `http://${host}`;
  const code = (secret: string, off = 0) => totp(base32Decode(secret), clock.t + off * 30_000);
  const h: Harness = {
    base, host, dir, clock, inbox, setup,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => { store.db.close(); r(); }); }),
    client: () => new Client(base),
    code,
    async enrol() {
      const c = new Client(base);
      const start = await c.post('/api/auth/login', { passcode: PASS, setup: h.setup });
      if (!start.body.enrol) throw new Error('no enrol ticket: ' + JSON.stringify(start.body));
      const secret = start.body.enrol.secret as string;
      const done = await c.post('/api/auth/enrol/confirm', { id: start.body.enrol.id, code: code(secret) });
      if (done.status !== 200) throw new Error('confirm failed ' + JSON.stringify(done.body));
      clock.t += 31_000;
      return { c, secret, codes: done.body.recoveryCodes as string[] };
    },
  };
  return h;
}

export async function login(h: Harness, secret: string): Promise<Client> {
  const c = h.client();
  h.clock.t += 31_000;
  const r = await c.post('/api/auth/login', { passcode: PASS, code: h.code(secret) });
  if (r.status !== 200) throw new Error('login failed ' + JSON.stringify(r.body));
  return c;
}

// Spawns the real broker entry (server/main.ts) to check bind refusal, loopback-only listening,
// CORS removal, config-save auth, existing reads, and that secrets never reach the logs.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { AuthStore } from '../auth/store.js';
import { base32Decode, totp } from '../auth/totp.js';
import { Client, PASS } from './http-helpers.js';
import { tmpDir } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MAIN = path.join(ROOT, 'server/main.ts');

function freePort(): Promise<number> {
  return new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
}
const baseEnv = (extra: Record<string, string>) => {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
  return { ...env, ...extra };
};

test('C1c broker refuses to start with BROKER_BIND unset, empty or a wildcard', () => {
  for (const bind of [undefined, '', '0.0.0.0', '::', '[::]', 'localhost']) {
    const env = baseEnv({ PORT: '1' });
    if (bind !== undefined) env.BROKER_BIND = bind;
    const r = spawnSync(process.execPath, ['--import', 'tsx', MAIN], { env, encoding: 'utf8', timeout: 20_000 });
    assert.notEqual(r.status, 0, String(bind));
    assert.match(r.stderr, /BROKER_BIND/, String(bind));
  }
});

let proc: ChildProcess; let port: number; let logs = ''; let dir: string; let setup = '';
before(async () => {
  dir = tmpDir();
  port = await freePort();
  setup = new AuthStore(dir).setPasscode(PASS)!;
  fs.writeFileSync(path.join(dir, 'inbox-enabled'), 'on');
  proc = spawn(process.execPath, ['--import', 'tsx', MAIN], {
    env: baseEnv({ BROKER_BIND: '127.0.0.1', PORT: String(port), INBOX_DATA_DIR: dir, CONFIG_PATH: path.join(dir, 'config.json') }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout!.on('data', (d) => { logs += d; });
  proc.stderr!.on('data', (d) => { logs += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('broker did not start: ' + logs);
});
after(() => { proc.kill(); });

test('C1c listens on loopback only', async () => {
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && a['internal'] === false);
  if (lan) {
    const ok = await new Promise<boolean>((r) => {
      const s = net.connect({ host: lan.address, port }, () => { s.destroy(); r(true); });
      s.on('error', () => r(false));
      s.setTimeout(1500, () => { s.destroy(); r(false); });
    });
    assert.equal(ok, false, 'reachable on a non-loopback address');
  }
  const ss = spawnSync('ss', ['-ltn'], { encoding: 'utf8' });
  if (ss.status === 0) {
    const mine = ss.stdout.split('\n').filter((l) => l.includes(`:${port} `));
    assert.ok(mine.length > 0);
    for (const l of mine) assert.match(l, /127\.0\.0\.1:/);
  }
});

test('C11 config save needs a session; existing reads still work; no CORS anywhere', async () => {
  const base = `http://127.0.0.1:${port}`;
  const anon = new Client(base);
  const put = await anon.req('PUT', '/api/config', { title: 'x' });
  assert.equal(put.status, 401);
  assert.equal(put.body.error.code, 'unauthenticated');
  const health = await anon.get('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers['access-control-allow-origin'], undefined);
  const opt = await fetch(base + '/api/config', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'PUT' } });
  assert.equal(opt.headers.get('access-control-allow-origin'), null);
  assert.equal(opt.headers.get('access-control-allow-methods'), null);
  for (const p of ['/api/status', '/api/lab']) {
    const r = await fetch(base + p, { signal: AbortSignal.timeout(20_000) });
    assert.ok(r.status < 500 || r.status === 502, `${p} ${r.status}`);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  }
  // owner login, then the config save passes auth (it then fails upstream: no GitHub token here)
  const c = new Client(base);
  const start = await c.post('/api/auth/login', { passcode: PASS, setup });
  const secret = start.body.enrol.secret as string;
  const conf = await c.post('/api/auth/enrol/confirm', { id: start.body.enrol.id, code: totp(base32Decode(secret), Date.now()) });
  assert.equal(conf.status, 200);
  const saved = await c.req('PUT', '/api/config', { title: 'x', categories: [] });
  assert.ok(![401, 403].includes(saved.status), `config save blocked: ${saved.status}`);
  const items = await c.get('/api/inbox/items');
  assert.equal(items.status, 200);
  assert.equal(items.headers['access-control-allow-origin'], undefined);
  // C1 grep: nothing secret in the broker logs
  await new Promise((r) => setTimeout(r, 200));
  for (const s of [secret, PASS, setup, start.body.enrol.otpauth, ...conf.body.recoveryCodes, c.cookie.split('=')[1]]) {
    assert.ok(!logs.includes(s), 'secret material in logs');
  }
});

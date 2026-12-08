import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { AuthError, AuthStore, GLOBAL_GAP_MS, GLOBAL_MAX_FAILS, LOCK_MS, safeEqual } from '../auth/store.js';
import { clientKey } from '../http.js';
import { PASS, startHarness } from './http-helpers.js';
import { tmpDir } from './helpers.js';

const from = (ip: string) => ({ 'x-forwarded-for': ip });
const WRONG = { passcode: 'wrong-passcode!', code: '123456' };

test('C1d lockout is per client: an attacker locking itself out cannot lock the owner out', async () => {
  const h = await startHarness();
  try {
    const { secret } = await h.enrol();
    const attacker = h.client();
    for (let i = 0; i < 4; i++) assert.equal((await attacker.post('/api/auth/login', WRONG, from('203.0.113.9'))).status, 401);
    assert.equal((await attacker.post('/api/auth/login', WRONG, from('203.0.113.9'))).status, 429);
    assert.equal((await attacker.post('/api/auth/login', WRONG, from('203.0.113.9'))).status, 429);
    // the owner, from another address, still logs in
    h.clock.t += 31_000;
    const owner = await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(secret) }, from('198.51.100.7'));
    assert.equal(owner.status, 200);
    // the attacker stays locked for the fixed window, then may try again
    h.clock.t += LOCK_MS - 31_000 - 1;
    assert.equal((await attacker.post('/api/auth/login', WRONG, from('203.0.113.9'))).status, 429);
    h.clock.t += 2;
    assert.equal((await attacker.post('/api/auth/login', WRONG, from('203.0.113.9'))).status, 401);
    // the owner CLI can clear every limit
    const auth = new AuthStore(h.dir, () => h.clock.t);
    auth.unlock();
    assert.equal(auth.status().lockedClients, 0);
  } finally { await h.close(); }
});

test('C1d many addresses only trigger a global slow mode; the owner still gets in after the gap', async () => {
  const h = await startHarness();
  try {
    const { secret } = await h.enrol();
    for (let i = 0; i < GLOBAL_MAX_FAILS; i++) {
      assert.equal((await h.client().post('/api/auth/login', WRONG, from(`203.0.113.${i + 1}`))).status, 401);
    }
    // a fresh code step for the owner, then one more failure so the gap starts now
    h.clock.t += 31_000;
    assert.equal((await h.client().post('/api/auth/login', WRONG, from('203.0.113.200'))).status, 401);
    // inside the gap after the last failure: throttled (not counted), even for a clean address
    const throttled = await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(secret) }, from('198.51.100.7'));
    assert.equal(throttled.status, 429);
    h.clock.t += GLOBAL_GAP_MS;
    const owner = await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(secret) }, from('198.51.100.7'));
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    assert.equal(new AuthStore(h.dir, () => h.clock.t).status().slowMode, true);
    // a sustained flood keeps new addresses throttled, but the owner's known address is exempt
    assert.equal((await h.client().post('/api/auth/login', WRONG, from('203.0.113.201'))).status, 401);
    h.clock.t += 31_000;
    assert.equal((await h.client().post('/api/auth/login', WRONG, from('203.0.113.202'))).status, 401);
    assert.equal((await h.client().post('/api/auth/login', WRONG, from('203.0.113.203'))).status, 429);
    const known = await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(secret) }, from('198.51.100.7'));
    assert.equal(known.status, 200, 'a recently successful address skips the global gap');
  } finally { await h.close(); }
});

test('C1d forwarded addresses are trusted only from a loopback peer (right-most entry)', () => {
  const req = (peer: string, headers: Record<string, string>) => ({ socket: { remoteAddress: peer }, headers } as unknown as IncomingMessage);
  assert.equal(clientKey(req('127.0.0.1', { 'x-forwarded-for': '1.1.1.1, 203.0.113.4' })), '203.0.113.4');
  assert.equal(clientKey(req('::ffff:127.0.0.1', { 'x-real-ip': '203.0.113.5' })), '203.0.113.5');
  assert.equal(clientKey(req('::1', {})), '::1');
  assert.equal(clientKey(req('198.51.100.20', { 'x-forwarded-for': '203.0.113.4', 'x-real-ip': '203.0.113.4' })), '198.51.100.20');
});

test('C1d setup code expires after 24 h; recovery codes are salted; legacy unsalted codes still work once', async () => {
  const dir = tmpDir();
  const clock = { t: Date.UTC(2026, 11, 5, 17) };
  const auth = new AuthStore(dir, () => clock.t);
  const setup = auth.setPasscode(PASS)!;
  clock.t += 24 * 3600_000 + 1;
  await assert.rejects(auth.login({ passcode: PASS, setup }), (e: AuthError) => e.code === 'invalid_credentials');
  const fresh = auth.resetTotp();
  const r = await auth.login({ passcode: PASS, setup: fresh });
  assert.ok(r.enrol);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'));
  assert.equal(raw.setup.hash.length, 64);
  // legacy entry (unsalted SHA-256 of the normalised code) is still accepted, once
  const legacyCode = 'abcd-efgh-jkmn';
  raw.totp = { secret: 'JBSWY3DPEHPK3PXP', lastStep: 0 };
  raw.recovery = [{ hash: createHash('sha256').update('abcdefghjkmn').digest('hex'), used: null }];
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(raw), { mode: 0o600 });
  const s1 = await auth.login({ passcode: PASS, recovery: legacyCode });
  assert.ok(s1.session?.reenrol);
  await assert.rejects(auth.login({ passcode: PASS, recovery: legacyCode }), (e: AuthError) => e.code === 'invalid_credentials');
});

test('C1d new recovery codes are stored with a per-code salt', async () => {
  const h = await startHarness();
  try {
    const { codes } = await h.enrol();
    const raw = JSON.parse(fs.readFileSync(path.join(h.dir, 'auth.json'), 'utf8'));
    assert.equal(raw.recovery.length, codes.length);
    const salts = new Set(raw.recovery.map((r: { salt: string }) => r.salt));
    assert.equal(salts.size, codes.length);
    for (const c of codes) assert.ok(!JSON.stringify(raw).includes(c.replace(/-/g, '')));
  } finally { await h.close(); }
});

test('C1d auth.json writes take a lock file; a held lock makes writers wait, then report busy', () => {
  const dir = tmpDir();
  const auth = new AuthStore(dir);
  auth.setPasscode(PASS);
  const lock = path.join(dir, 'auth.json.lock');
  fs.writeFileSync(lock, '');
  const t0 = Date.now();
  assert.throws(() => auth.revokeSessions(), (e: AuthError) => e.code === 'busy');
  assert.ok(Date.now() - t0 >= 2_900);
  // a stale lock (older than 10 s) is broken
  const old = new Date(Date.now() - 20_000);
  fs.utimesSync(lock, old, old);
  assert.equal(auth.revokeSessions(), 0);
  assert.equal(fs.existsSync(lock), false);
});

test('C1d constant-time compare helper', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual(undefined, 'abc'), false);
});

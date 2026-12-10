import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ABSOLUTE_MS, AuthStore, IDLE_MS } from '../auth/store.js';
import { base32Decode, base32Encode, hotp, totp, verifyTotp } from '../auth/totp.js';
import { PASS, login, startHarness } from './http-helpers.js';

test('C1b RFC 6238 known-answer vectors (SHA1, SHA256, SHA512) and RFC 4226 HOTP', () => {
  const k1 = Buffer.from('12345678901234567890');
  const k256 = Buffer.from('12345678901234567890123456789012');
  const k512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234');
  const vec: Array<[number, string, string, string]> = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [t, s1, s256, s512] of vec) {
    assert.equal(totp(k1, t * 1000, 8, 'sha1'), s1);
    assert.equal(totp(k256, t * 1000, 8, 'sha256'), s256);
    assert.equal(totp(k512, t * 1000, 8, 'sha512'), s512);
  }
  const hv = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  hv.forEach((v, i) => assert.equal(hotp(k1, i), v));
  assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI');
  assert.equal(base32Decode('MZXW6YTBOI').toString(), 'foobar');
  const sec = base32Encode(k1);
  const t = 1_700_000_000_000;
  assert.notEqual(verifyTotp(sec, totp(k1, t - 30_000), t), null, '-1 step');
  assert.notEqual(verifyTotp(sec, totp(k1, t + 30_000), t), null, '+1 step');
  assert.equal(verifyTotp(sec, totp(k1, t - 60_000), t), null, '-2 steps');
  assert.equal(verifyTotp(sec, 'abcdef', t), null);
});

test('C1b enrolment order: passcode alone gives a ticket and no cookie; file is 0600', async () => {
  const h = await startHarness();
  try {
    const c = h.client();
    // M2: the passcode alone cannot start the first enrolment; the CLI setup code is required
    const noSetup = await c.post('/api/auth/login', { passcode: PASS });
    assert.equal(noSetup.status, 400); assert.equal(noSetup.body.error.code, 'setup_required'); assert.equal(noSetup.body.enrol, undefined);
    const badSetup = await c.post('/api/auth/login', { passcode: PASS, setup: 'aaaaa-bbbbb' });
    assert.equal(badSetup.status, 401); assert.equal(badSetup.body.enrol, undefined);
    const r = await c.post('/api/auth/login', { passcode: PASS, setup: h.setup });
    assert.equal(r.status, 200);
    assert.ok(r.body.enrol.otpauth.startsWith('otpauth://totp/'));
    assert.equal(r.headers['set-cookie'], undefined);
    assert.equal((await c.get('/api/inbox/items')).status, 401);
    const bad = await c.post('/api/auth/enrol/confirm', { id: r.body.enrol.id, code: '000000' === h.code(r.body.enrol.secret) ? '111111' : '000000' });
    assert.equal(bad.status, 401); assert.equal(c.cookie, '');
    const ok = await c.post('/api/auth/enrol/confirm', { id: r.body.enrol.id, code: h.code(r.body.enrol.secret) });
    assert.equal(ok.status, 200); assert.equal(ok.body.recoveryCodes.length, 8);
    assert.ok(c.cookie);
    // POSIX modes only: Windows reports 0o666 for every file.
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(h.dir, 'auth.json')).mode & 0o777, 0o600);
    // recovery codes are stored hashed only
    const raw = fs.readFileSync(path.join(h.dir, 'auth.json'), 'utf8');
    for (const rc of ok.body.recoveryCodes) assert.ok(!raw.includes(rc));
    assert.ok(!raw.includes(PASS));
  } finally { await h.close(); }
});

test('C1b reset-totp and set-passcode revoke every session; old codes and old passcode fail', async () => {
  const h = await startHarness();
  try {
    const { c, secret, codes } = await h.enrol();
    const auth = new AuthStore(h.dir, () => h.clock.t);
    const newSetup = auth.resetTotp();
    assert.equal((await c.get('/api/inbox/items')).status, 401);
    h.clock.t += 31_000;
    const noSetup = await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(secret) });
    assert.equal(noSetup.body.error.code, 'setup_required');
    const old = await h.client().post('/api/auth/login', { passcode: PASS, setup: h.setup });
    assert.equal(old.status, 401, 'the first setup code was used up by the first enrolment');
    const again = await h.client().post('/api/auth/login', { passcode: PASS, setup: newSetup });
    assert.ok(again.body.enrol, 'after reset the passcode + new setup code starts enrolment');
    assert.equal(again.headers['set-cookie'], undefined);
    assert.ok(!(await h.client().post('/api/auth/login', { passcode: PASS, recovery: codes[1] })).headers['set-cookie']);
    h.setup = newSetup;
    const e2 = await h.enrol();
    auth.setPasscode('a-brand-new-passcode');
    assert.equal((await e2.c.get('/api/inbox/items')).status, 401);
    h.clock.t += 31_000;
    assert.equal((await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(e2.secret) })).status, 401);
    h.clock.t += 31_000;
    assert.equal((await h.client().post('/api/auth/login', { passcode: 'a-brand-new-passcode', code: h.code(e2.secret) })).status, 200);
  } finally { await h.close(); }
});

test('C1b sessions: 12 h idle expiry, 7 day absolute expiry with activity', async () => {
  const h = await startHarness();
  try {
    const { secret } = await h.enrol();
    const idle = await login(h, secret);
    h.clock.t += IDLE_MS + 1000;
    assert.equal((await idle.get('/api/inbox/items')).status, 401);
    const active = await login(h, secret);
    const born = h.clock.t;
    while (h.clock.t - born < ABSOLUTE_MS - 6 * 3600_000) {
      h.clock.t += 6 * 3600_000;
      assert.equal((await active.get('/api/inbox/badge')).status, 200);
    }
    h.clock.t = born + ABSOLUTE_MS + 1000;
    assert.equal((await active.get('/api/inbox/badge')).status, 401);
  } finally { await h.close(); }
});

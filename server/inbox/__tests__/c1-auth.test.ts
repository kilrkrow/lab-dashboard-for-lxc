import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, PASS, login, startHarness, type Harness } from './http-helpers.js';

let h: Harness;
before(async () => { h = await startHarness(); });
after(async () => { await h.close(); });

test('C1 every inbox route is 401 without a session', async () => {
  const c = h.client();
  for (const p of ['/api/inbox/items', '/api/inbox/items/dove-tango-1', '/api/inbox/badge', '/api/inbox/search?q=x']) {
    assert.equal((await c.get(p)).status, 401, p);
  }
  assert.equal((await c.post('/api/inbox/items', { title: 'x' })).status, 401);
  assert.equal((await c.req('PUT', '/api/config', {})).status, 401);
});

test('C1 login rules, cookie flags, lockout, recovery code once, CSRF, origin, CORS, 405, forwarded headers', async () => {
  const { c, secret, codes } = await h.enrol();
  // passcode alone after enrolment: rejected, no cookie
  const a = h.client();
  const r1 = await a.post('/api/auth/login', { passcode: PASS });
  assert.equal(r1.status, 400); assert.equal(r1.body.error.code, 'code_required'); assert.equal(a.cookie, '');
  // wrong code
  const r2 = await a.post('/api/auth/login', { passcode: PASS, code: '000000' === h.code(secret) ? '111111' : '000000' });
  assert.equal(r2.status, 401); assert.equal(a.cookie, '');
  // valid -> cookie with flags
  h.clock.t += 31_000;
  const r3 = await a.post('/api/auth/login', { passcode: PASS, code: h.code(secret) });
  assert.equal(r3.status, 200);
  const sc = String(r3.headers['set-cookie']);
  for (const f of ['HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(sc.includes(f), f);
  // replayed code refused
  const r3b = await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(secret) });
  assert.equal(r3b.status, 401);

  // CSRF and Origin on inbox writes
  assert.equal((await c.post('/api/inbox/items', { title: 'x' }, { 'x-inbox-csrf': '' })).status, 403);
  const foreign = new Client(h.base, 'https://evil.example'); foreign.cookie = c.cookie; foreign.csrf = c.csrf;
  assert.equal((await foreign.post('/api/inbox/items', { title: 'x' })).status, 403);
  const noOrigin = new Client(h.base, null); noOrigin.cookie = c.cookie; noOrigin.csrf = c.csrf;
  assert.equal((await noOrigin.post('/api/inbox/items', { title: 'x' })).status, 403);
  assert.equal((await c.post('/api/inbox/items', { title: 'ok' })).status, 201);
  // CSRF on config save too
  assert.equal((await c.req('PUT', '/api/config', {}, { 'x-inbox-csrf': 'nope' })).status, 403);
  assert.equal((await c.req('PUT', '/api/config', {})).status, 200);
  // no CORS header; DELETE / PUT / PATCH 405
  const g = await c.get('/api/inbox/items');
  assert.equal(g.headers['access-control-allow-origin'], undefined);
  for (const m of ['DELETE', 'PUT', 'PATCH']) assert.equal((await c.req(m, '/api/inbox/items/x', {})).status, 405, m);
  // forwarded identity headers grant nothing; a bearer token grants nothing
  const fw = h.client();
  for (const hd of <Record<string, string>[]>[{ 'remote-user': 'owner' }, { 'x-forwarded-user': 'owner' }, { 'x-remote-user': 'owner' }, { 'x-auth-request-user': 'owner' }, { authorization: 'Bearer abc' }]) {
    assert.equal((await fw.get('/api/inbox/items', hd)).status, 401, JSON.stringify(hd));
  }

  // recovery code works once and forces re-enrolment
  const rc = h.client();
  const r4 = await rc.post('/api/auth/login', { passcode: PASS, recovery: codes[0] });
  assert.equal(r4.status, 200); assert.equal(r4.body.reenrol, true);
  assert.equal((await rc.get('/api/inbox/items')).status, 403);
  assert.equal((await rc.get('/api/inbox/items')).body.error.code, 'reenrol_required');
  assert.equal((await rc.req('PUT', '/api/config', {})).status, 403);
  assert.equal((await h.client().post('/api/auth/login', { passcode: PASS, recovery: codes[0] })).status, 401);
  const st = await rc.post('/api/auth/enrol/start', {});
  assert.equal(st.status, 200);
  const done = await rc.post('/api/auth/enrol/confirm', { id: st.body.enrol.id, code: h.code(st.body.enrol.secret) });
  assert.equal(done.status, 200);
  assert.equal((await rc.get('/api/inbox/items')).status, 200);
  // re-enrolment revoked the other sessions and the old secret
  assert.equal((await c.get('/api/inbox/items')).status, 401);
  h.clock.t += 31_000;
  assert.equal((await h.client().post('/api/auth/login', { passcode: PASS, code: h.code(secret) })).status, 401);
});

test('C1 five failures lock for a fixed 15 minutes that further attempts do not extend', async () => {
  const x = await startHarness();
  try {
    const { secret } = await x.enrol();
    const c = x.client();
    for (let i = 0; i < 4; i++) assert.equal((await c.post('/api/auth/login', { passcode: 'wrong-passcode!', code: '123456' })).status, 401);
    const fifth = await c.post('/api/auth/login', { passcode: 'wrong-passcode!', code: '123456' });
    assert.equal(fifth.status, 429);
    const start = x.clock.t;
    x.clock.t = start + 14 * 60_000;
    // a correct login during the lock is refused and does not extend it
    assert.equal((await c.post('/api/auth/login', { passcode: PASS, code: x.code(secret) })).status, 429);
    x.clock.t = start + 15 * 60_000;
    assert.equal((await c.post('/api/auth/login', { passcode: PASS, code: x.code(secret) })).status, 200);
  } finally { await x.close(); }
});

test('C1 logout this session leaves others; logout everywhere revokes all', async () => {
  const x = await startHarness();
  try {
    const { c, secret } = await x.enrol();
    const d = await login(x, secret);
    assert.equal((await c.post('/api/auth/logout')).status, 200);
    assert.equal((await c.get('/api/inbox/items')).status, 401);
    assert.equal((await d.get('/api/inbox/items')).status, 200);
    const e = await login(x, secret);
    assert.equal((await e.post('/api/auth/logout-all')).status, 200);
    assert.equal((await d.get('/api/inbox/items')).status, 401);
  } finally { await x.close(); }
});

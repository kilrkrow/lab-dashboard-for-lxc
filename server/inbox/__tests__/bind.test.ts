import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateBind, validatePort } from '../bind.js';
import { nodeVersionOk } from '../sqlite.js';

test('bind guard refuses unset, empty, wildcard and hostnames', () => {
  for (const v of [undefined, '', ' ', '0.0.0.0', '::', '[::]', '::0', '::ffff:0.0.0.0', '0:0:0:0:0:0:0:0', '*', 'localhost', 'example.com']) {
    assert.throws(() => validateBind('BIND', v), String(v));
  }
  assert.equal(validateBind('BIND', '127.0.0.1'), '127.0.0.1');
  assert.equal(validateBind('BIND', '::1'), '::1');
  assert.equal(validatePort('P', undefined, 8787), 8787);
  assert.throws(() => validatePort('P', '70000', 1));
});

test('node version gate', () => {
  assert.equal(nodeVersionOk('20.19.2'), false);
  assert.equal(nodeVersionOk('22.12.0'), false);
  assert.equal(nodeVersionOk('22.13.0'), false);
  assert.equal(nodeVersionOk('22.15.9'), false);
  assert.equal(nodeVersionOk('22.16.0'), true);
  assert.equal(nodeVersionOk('24.1.0'), true);
});

test('isLoopbackBind: only 127.0.0.0/8 and ::1 count as loopback', async () => {
  const { isLoopbackBind } = await import('../bind.js');
  for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackBind(a), true, a);
  for (const a of ['192.0.2.10', '198.51.100.1', '::2', 'fe80::1']) assert.equal(isLoopbackBind(a), false, a);
});

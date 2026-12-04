import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMacro, createMicro } from '../actions.js';
import { MACRO_ID_RE, MICRO_ID_RE, microWord, parseId } from '../ids.js';
import { HOMOPHONE_GROUPS, MACRO_WORDS, MICRO_WORDS } from '../words.generated.js';
import { OWNER, expectCode, fresh } from './helpers.js';

const NATO = ['alpha','bravo','charlie','delta','echo','foxtrot','golf','hotel','india','juliet','kilo','lima','mike','november','oscar','papa','quebec','romeo','sierra','tango','uniform','victor','whiskey','xray','yankee','zulu'];

test('B3 id regexes', () => {
  assert.ok(MACRO_ID_RE.test('dove-tango-1'));
  assert.ok(MICRO_ID_RE.test('dove-tango-1-alpha'));
  for (const bad of ['dove-tango-01', 'dove-tango-0', 'dove-tango-1234567', 'Dove-tango-1', 'dove-tango', 'dove-tango-1-']) {
    assert.equal(parseId(bad), null, bad);
  }
  assert.ok(MACRO_ID_RE.test('dove-tango-999999'));
});

test('B3 10,000 generated ids, zero collisions', () => {
  const ctx = fresh();
  const seen = new Set<string>();
  for (let i = 0; i < 10_000; i++) {
    const id = createMacro(ctx, OWNER, { title: `t${i}` }).id;
    assert.ok(MACRO_ID_RE.test(id));
    seen.add(id);
  }
  assert.equal(seen.size, 10_000);
});

test('B3 micro order, non-reuse, 101st refused', () => {
  const ctx = fresh();
  const m = createMacro(ctx, OWNER, { title: 'm' }, 'dove-tango-1');
  for (let i = 0; i < 100; i++) {
    const mi = createMicro(ctx, OWNER, { parent: m.id, title: `x${i}` });
    assert.equal(mi.id, `${m.id}-${microWord(i)}`);
  }
  assert.equal(microWord(0), 'alpha');
  assert.equal(microWord(25), 'zulu');
  expectCode(() => createMicro(ctx, OWNER, { parent: m.id, title: 'over' }), 'limit');
});

test('B3 word-list lint', () => {
  const charset = /^[a-z]{3,10}$/;
  assert.ok(MACRO_WORDS.length >= 500, 'macro list size');
  assert.equal(MICRO_WORDS.length, 100);
  assert.deepEqual(MICRO_WORDS.slice(0, 26), NATO);
  const all = [...MACRO_WORDS, ...MICRO_WORDS];
  for (const w of all) assert.match(w, charset, w);
  assert.equal(new Set(all).size, all.length, 'lists disjoint and unique');
  const homophones = new Set(HOMOPHONE_GROUPS.flat());
  for (const w of all) assert.ok(!homophones.has(w), `homophone ${w}`);
  for (const w of MACRO_WORDS) assert.ok(!NATO.includes(w), `nato ${w}`);
});

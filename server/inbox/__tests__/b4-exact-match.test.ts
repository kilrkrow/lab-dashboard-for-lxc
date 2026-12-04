import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addNote, createMacro, createMicro } from '../actions.js';
import { search } from '../query.js';
import { rowCounts } from '../snapshot.js';
import { OWNER, fresh } from './helpers.js';

test('B4 near-miss ids refused with at most 3 suggestions and no change', () => {
  const ctx = fresh();
  const m = createMacro(ctx, OWNER, { title: 'm' }, 'dove-tango-1');
  createMicro(ctx, OWNER, { parent: m.id, title: 'a' });
  const before = rowCounts(ctx.db);
  for (const bad of ['Dove-Tango-1', 'dove-tango-1 ', 'dovetango1', 'dove-tango-1-alfa']) {
    try { addNote(ctx, OWNER, bad, 'x'); assert.fail(`accepted ${bad}`); }
    catch (e) {
      const err = e as { code: string; details?: { suggestions?: string[] } };
      assert.equal(err.code, 'bad_id', bad);
      assert.ok((err.details?.suggestions ?? []).length <= 3);
    }
  }
  assert.deepEqual(rowCounts(ctx.db), before);
});

test('B4 fuzzy matching only in search()', () => {
  const ctx = fresh();
  createMacro(ctx, OWNER, { title: 'garden hose repair' }, 'dove-tango-1');
  const r = search(ctx.db, 'dove-tango-l');
  assert.ok(r.suggestions.includes('dove-tango-1'));
  assert.deepEqual(search(ctx.db, 'hose').ids, ['dove-tango-1']);
  assert.deepEqual(search(ctx.db, '"; DROP TABLE items; --').ids, []);
});

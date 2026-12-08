import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addNote, createMacro, editItem, setPriority } from '../actions.js';
import { listItems } from '../query.js';
import { OWNER, fresh } from './helpers.js';

test('B6 revisions, notes immutable, priority history', () => {
  const ctx = fresh();
  let m = createMacro(ctx, OWNER, { title: 'one' }, 'dove-tango-1');
  m = editItem(ctx, OWNER, m.id, { title: 'two' }, m.version);
  m = editItem(ctx, OWNER, m.id, { title: 'three' }, m.version);
  const revs = ctx.db.prepare('SELECT title FROM revisions WHERE item_id = ? ORDER BY id').all(m.id) as Array<{ title: string }>;
  assert.deepEqual(revs.map((r) => r.title), ['one', 'two', 'three']);
  addNote(ctx, OWNER, m.id, 'hello');
  assert.throws(() => ctx.db.exec("UPDATE notes SET body = 'changed'"));
  for (const p of [1, 0, 3]) m = setPriority(ctx, OWNER, m.id, p, m.version);
  const ph = ctx.db.prepare('SELECT count(*) AS c FROM priority_history WHERE item_id = ?').get(m.id) as { c: number };
  assert.equal(ph.c, 3);
});

test('B6 ordering with an injected clock and overdue computed', () => {
  const ctx = fresh();
  const t0 = ctx.clock.t;
  const a = createMacro(ctx, OWNER, { title: 'a', priority: 2 }, 'dove-tango-1');
  ctx.clock.t += 1000;
  const b = createMacro(ctx, OWNER, { title: 'b', priority: 2, due_at: new Date(t0 + 3600e3).toISOString() }, 'dove-tango-2');
  ctx.clock.t += 1000;
  const c = createMacro(ctx, OWNER, { title: 'c', priority: 0 }, 'dove-tango-3');
  ctx.clock.t += 1000;
  const d = createMacro(ctx, OWNER, { title: 'd', priority: 2, due_at: new Date(t0 + 60e3).toISOString() }, 'dove-tango-4');
  const order = listItems(ctx.db, t0).map((i) => i.id);
  assert.deepEqual(order, [c.id, d.id, b.id, a.id]);
  const later = listItems(ctx.db, t0 + 7200e3);
  assert.deepEqual(later.filter((i) => i.overdue).map((i) => i.id).sort(), [b.id, d.id].sort());
  assert.ok(later.every((i) => i.needs_planning));
});

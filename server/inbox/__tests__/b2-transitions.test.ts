import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as A from '../actions.js';
import { TRANSITIONS, type Action } from '../policy.js';
import { OWNER, PLANNER, READER, WRITER, WRITER2, expectCode, fresh } from './helpers.js';

// Independent hand copy of spec R1 rows 1-17 (O, P, W, R).
const SPEC: Record<Action, [string, string, string, string]> = {
  create_macro: ['yes', 'yes', 'yes', 'no'],
  create_micro: ['yes', 'yes', 'no', 'no'],
  complete: ['yes', 'no', 'no', 'no'],
  reopen: ['yes', 'no', 'no', 'no'],
  flag_ready: ['yes', 'if_assignee', 'if_assignee', 'no'],
  unflag_ready: ['yes', 'any_wip', 'own_flag', 'no'],
  claim: ['no', 'yes', 'yes', 'no'],
  release: ['yes', 'any_wip', 'own_claim', 'no'],
  assign: ['yes', 'yes', 'no', 'no'],
  set_priority: ['yes', 'yes', 'no', 'no'],
  set_due: ['yes', 'yes', 'at_creation', 'no'],
  edit: ['yes', 'own_items', 'own_items', 'no'],
  add_note: ['yes', 'yes', 'yes', 'no'],
  add_link: ['yes', 'yes', 'yes', 'no'],
  reparent: ['no', 'no', 'no', 'no'],
  delete: ['no', 'no', 'no', 'no'],
  seen: ['yes', 'no', 'no', 'no'],
};

test('B2 data table equals the independent spec copy', () => {
  assert.equal(Object.keys(SPEC).length, 17);
  for (const [action, [o, p, w, r]] of Object.entries(SPEC)) {
    assert.deepEqual(TRANSITIONS[action as Action], { owner: o, planner: p, write: w, read: r }, action);
  }
});

test('B2 read scope is refused for every write action', () => {
  const ctx = fresh();
  const m = A.createMacro(ctx, OWNER, { title: 'm' }, 'dove-tango-1');
  const v = m.version;
  const calls: Array<() => unknown> = [
    () => A.createMacro(ctx, READER, { title: 'x' }),
    () => A.createMicro(ctx, READER, { parent: m.id, title: 'x' }),
    () => A.complete(ctx, READER, m.id, v),
    () => A.flagReady(ctx, READER, m.id, v),
    () => A.claim(ctx, READER, m.id, v),
    () => A.setPriority(ctx, READER, m.id, 1, v),
    () => A.editItem(ctx, READER, m.id, { title: 'y' }, v),
    () => A.addNote(ctx, READER, m.id, 'x'),
    () => A.addLink(ctx, READER, m.id, 'https://example.com'),
    () => A.markSeen(ctx, READER, m.id),
  ];
  for (const c of calls) expectCode(c, 'forbidden');
});

test('B2 scenario cells', () => {
  const ctx = fresh();
  const m = A.createMacro(ctx, OWNER, { title: 'm' }, 'dove-tango-1');
  // owner-only actions
  expectCode(() => A.complete(ctx, PLANNER, m.id, m.version), 'forbidden');
  expectCode(() => A.markSeen(ctx, WRITER, m.id), 'forbidden');
  expectCode(() => A.claim(ctx, OWNER, m.id, m.version), 'forbidden');
  // write may not create micros or set priority
  expectCode(() => A.createMicro(ctx, WRITER, { parent: m.id, title: 'x' }), 'forbidden');
  expectCode(() => A.setPriority(ctx, WRITER, m.id, 1, m.version), 'forbidden');
  expectCode(() => A.createMacro(ctx, WRITER, { title: 'urgent', priority: 0 }), 'forbidden');
  // write sets due only at creation
  const wm = A.createMacro(ctx, WRITER, { title: 'w', due_at: '2026-12-10T00:00:00Z' });
  expectCode(() => A.setDue(ctx, WRITER, wm.id, '2026-12-11T00:00:00Z', wm.version), 'forbidden');
  // edit own items only
  expectCode(() => A.editItem(ctx, WRITER, m.id, { title: 'z' }, m.version), 'forbidden');
  A.editItem(ctx, WRITER, wm.id, { title: 'w2' }, wm.version);
  // flag only if assignee
  expectCode(() => A.flagReady(ctx, WRITER, m.id, m.version), 'forbidden');
  let c = A.claim(ctx, WRITER, m.id, m.version);
  expectCode(() => A.claim(ctx, WRITER2, m.id, c.version), 'conflict');
  c = A.flagReady(ctx, WRITER, m.id, c.version);
  assert.equal(c.ready, 1);
  // write unflags own flag only; planner any wip
  const p = A.assign(ctx, OWNER, wm.id, WRITER2.name, A.getItem(ctx.db, wm.id)!.version);
  const f2 = A.flagReady(ctx, WRITER2, p.id, p.version);
  expectCode(() => A.unflagReady(ctx, WRITER, f2.id, f2.version), 'forbidden');
  A.unflagReady(ctx, PLANNER, f2.id, f2.version);
  // release own claim only
  expectCode(() => A.release(ctx, WRITER2, m.id, c.version), 'forbidden');
  A.release(ctx, WRITER, m.id, c.version);
  // forged identity
  expectCode(() => A.createMacro(ctx, WRITER, { title: 'x', actor: 'owner' }), 'invalid_input');
});

test('B2 complete cascade needs the exact open micro count; no micro under complete macro', () => {
  const ctx = fresh();
  const m = A.createMacro(ctx, OWNER, { title: 'm' }, 'dove-tango-1');
  A.createMicro(ctx, OWNER, { parent: m.id, title: 'a' });
  A.createMicro(ctx, OWNER, { parent: m.id, title: 'b' });
  let cur = A.getItem(ctx.db, m.id)!;
  expectCode(() => A.complete(ctx, OWNER, m.id, cur.version), 'invalid_state');
  expectCode(() => A.complete(ctx, OWNER, m.id, cur.version, { cascade: { openMicros: 1 } }), 'invalid_state');
  A.complete(ctx, OWNER, m.id, cur.version, { cascade: { openMicros: 2 } });
  cur = A.getItem(ctx.db, m.id)!;
  assert.equal(cur.state, 'complete');
  expectCode(() => A.createMicro(ctx, OWNER, { parent: m.id, title: 'c' }), 'invalid_state');
  // reopening a micro reopens the parent
  const mic = A.getItem(ctx.db, `${m.id}-alpha`)!;
  A.reopen(ctx, OWNER, mic.id, mic.version);
  assert.equal(A.getItem(ctx.db, m.id)!.state, 'wip');
});

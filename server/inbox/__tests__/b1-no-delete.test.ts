import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addLink, addNote, assign, createMacro, createMicro, flagReady, getItem, setDue, setPriority } from '../actions.js';
import { APPEND_ONLY_TABLES, NO_DELETE_TABLES } from '../schema.js';
import { rowCounts } from '../snapshot.js';
import { issueToken } from '../tokens.js';
import { OWNER, WRITER, fresh } from './helpers.js';

test('B1 DELETE refused on every guarded table; append-only rows refuse UPDATE', () => {
  const ctx = fresh();
  const m = createMacro(ctx, OWNER, { title: 'one' }, 'dove-tango-1');
  createMicro(ctx, OWNER, { parent: m.id, title: 'a' });
  addNote(ctx, OWNER, m.id, 'n');
  addLink(ctx, OWNER, m.id, 'https://example.com/x');
  let v = getItem(ctx.db, m.id)!.version;
  v = setPriority(ctx, OWNER, m.id, 1, v).version;
  v = setDue(ctx, OWNER, m.id, '2026-12-20T00:00:00Z', v).version;
  v = assign(ctx, OWNER, m.id, WRITER.name, v).version;
  flagReady(ctx, WRITER, m.id, v);
  issueToken(ctx.db, ctx.now(), OWNER, WRITER.name, 'write');
  const before = rowCounts(ctx.db);
  for (const t of NO_DELETE_TABLES) {
    assert.ok(before[t] > 0, `${t} has rows`);
    assert.throws(() => ctx.db.exec(`DELETE FROM ${t}`), /delete/i, t);
  }
  for (const t of APPEND_ONLY_TABLES) {
    assert.throws(() => ctx.db.exec(`UPDATE ${t} SET rowid = rowid`), /append|update/i, t);
  }
  assert.deepEqual(rowCounts(ctx.db), before);
  ctx.db.exec("INSERT INTO search_fts(search_fts) VALUES ('rebuild')");
});

test('B1 row counts are monotonic across a scripted session', () => {
  const ctx = fresh();
  let prev = rowCounts(ctx.db);
  for (let i = 1; i <= 5; i++) {
    const m = createMacro(ctx, OWNER, { title: `t${i}` });
    createMicro(ctx, OWNER, { parent: m.id, title: 'x' });
    const now = rowCounts(ctx.db);
    for (const k of Object.keys(now)) assert.ok(now[k] >= prev[k], k);
    prev = now;
  }
});

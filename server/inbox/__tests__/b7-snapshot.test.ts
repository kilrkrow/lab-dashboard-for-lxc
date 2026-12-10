import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addNote, createMacro, createMicro } from '../actions.js';
import { MIGRATIONS, migrate } from '../schema.js';
import { backupRaw, contentHash, exportPlain, prune, rowCounts, snapshot, verifySnapshot } from '../snapshot.js';
import { openDb } from '../sqlite.js';
import { openStore, validateDataDir } from '../store.js';
import { OWNER, fresh, tmpDir } from './helpers.js';

test('B7 a snapshot is taken before each later migration', () => {
  const dir = tmpDir();
  const db = openDb(path.join(dir, 'inbox.db'));
  const labels: string[] = [];
  migrate(db, { snapshot: (l) => { labels.push(l); } });
  assert.equal(labels.length, 0);
  const next = MIGRATIONS.length + 1;
  const v2 = [...MIGRATIONS, { version: next, name: 'probe', sql: 'CREATE TABLE probe (x INTEGER);' }];
  migrate(db, { snapshot: (l) => { labels.push(l); snapshot(db, path.join(dir, 'snapshots'), l, Date.now()); } }, v2);
  assert.deepEqual(labels, [`pre-migration-v${next}`]);
  assert.equal(fs.readdirSync(path.join(dir, 'snapshots')).length, 1);
  assert.throws(() => migrate(db), /newer than this build/);
  db.close();
});

test('B7 staged restore equals live counts and hash; export parses', () => {
  const dir = tmpDir();
  const ctx = fresh(path.join(dir, 'inbox.db'));
  const m = createMacro(ctx, OWNER, { title: 'm' }, 'dove-tango-1');
  createMicro(ctx, OWNER, { parent: m.id, title: 'a' });
  addNote(ctx, OWNER, m.id, 'note');
  const file = snapshot(ctx.db, path.join(dir, 'snapshots'), 'manual', ctx.clock.t);
  const v = verifySnapshot(file);
  assert.ok(v.ok);
  assert.deepEqual(v.counts, rowCounts(ctx.db));
  assert.equal(v.hash, contentHash(ctx.db));
  const ex = exportPlain(ctx.db, path.join(dir, 'export'), ctx.clock.t);
  const parsed = JSON.parse(fs.readFileSync(ex.json, 'utf8'));
  assert.deepEqual(parsed.counts, rowCounts(ctx.db));
  assert.equal(parsed.tables.items.length, 2);
  assert.match(fs.readFileSync(ex.markdown, 'utf8'), /dove-tango-1-alpha/);
  ctx.db.close();
});

test('B7 prune keeps the newest N', () => {
  const dir = tmpDir();
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, `inbox-202612${String(i + 1).padStart(2, '0')}T000000Z-x.db`), '');
  fs.writeFileSync(path.join(dir, 'inbox.db'), '');
  assert.equal(prune(dir, 14).length, 6);
  assert.ok(fs.existsSync(path.join(dir, 'inbox.db')));
});

test('B7 data dir guard', () => {
  assert.throws(() => validateDataDir(''));
  assert.throws(() => validateDataDir('relative/x'));
  assert.throws(() => validateDataDir('/var/www/html/inbox'));
  assert.throws(() => validateDataDir('/opt/app/dist/inbox'));
  const d = tmpDir();
  const s = openStore(d);
  assert.equal(s.dataDir, d);
  s.db.close();
});

test('B7 backup-raw copies the DB without migrating it; verify leaves the snapshot untouched', () => {
  const dir = tmpDir();
  assert.equal(backupRaw(path.join(dir, 'inbox.db'), path.join(dir, 'bk', 'none.db')), null);
  const s = openStore(dir);
  createMacro({ db: s.db, now: Date.now }, OWNER, { title: 'Backup probe' });
  const before = contentHash(s.db);
  s.db.close();
  const out = path.join(dir, 'bk', 'inbox-x.db');
  assert.equal(backupRaw(path.join(dir, 'inbox.db'), out), out);
  // POSIX modes only: Windows reports 0o666 for every file.
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.throws(() => backupRaw(path.join(dir, 'inbox.db'), out), /backup exists/);
  const bytes = fs.readFileSync(out);
  const v = verifySnapshot(out);
  assert.equal(v.ok, true);
  assert.equal(v.hash, before);
  assert.ok(bytes.equals(fs.readFileSync(out)), 'verify must not change the snapshot file');
  assert.equal(fs.existsSync(`${out}-wal`), false);
});

/**
 * Loads node:sqlite without printing Node's ExperimentalWarning, and opens a
 * database with the inbox defaults. Feature-detects the class name: Node 26
 * renamed DatabaseSync to Database (DatabaseSync stays as a deprecated alias).
 */
import { createRequire } from 'node:module';
import type * as SqliteNs from 'node:sqlite';

export type Db = SqliteNs.DatabaseSync;
type SqliteModule = typeof SqliteNs;

/** 22.13 unflagged node:sqlite; 22.16 is the first 22.x whose bundled SQLite has FTS5. */
export const MIN_NODE = [22, 16] as const;

let cached: SqliteModule | null = null;

export function nodeVersionOk(version = process.versions.node): boolean {
  const [maj, min] = version.split('.').map((n) => parseInt(n, 10));
  return maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1]);
}

export function loadSqlite(): SqliteModule {
  if (cached) return cached;
  if (!nodeVersionOk()) {
    throw new Error(`inbox needs Node >= ${MIN_NODE.join('.')} for node:sqlite (running ${process.versions.node})`);
  }
  const original = process.emitWarning;
  // Drop only the SQLite ExperimentalWarning; pass everything else through.
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    const message = typeof warning === 'string' ? warning : warning.message;
    const opt = rest[0];
    const type = typeof opt === 'string' ? opt
      : (opt && typeof opt === 'object' && 'type' in opt) ? String((opt as { type?: unknown }).type)
      : (typeof warning === 'object' ? warning.name : '');
    if (type === 'ExperimentalWarning' && /sqlite/i.test(message)) return;
    (original as (...a: unknown[]) => void).call(process, warning, ...rest);
  };
  process.emitWarning = filtered as typeof process.emitWarning;
  try {
    cached = createRequire(import.meta.url)('node:sqlite') as SqliteModule;
  } finally {
    process.emitWarning = original;
  }
  return cached;
}

export function openDb(file: string, timeoutMs = 5000): Db {
  const mod = loadSqlite();
  const Ctor = (mod as unknown as { Database?: typeof SqliteNs.DatabaseSync }).Database ?? mod.DatabaseSync;
  const db = new Ctor(file, { timeout: timeoutMs });
  db.exec('PRAGMA foreign_keys = ON');
  if (file !== ':memory:') {
    const mode = (db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string }).journal_mode;
    if (mode.toLowerCase() !== 'wal') throw new Error(`inbox database must run in WAL mode (got ${mode})`);
    db.exec('PRAGMA synchronous = NORMAL');
  }
  return db;
}

/** Read-only connection: sets no journal mode or other pragmas, so the file is not changed. */
export function openDbReadOnly(file: string, timeoutMs = 5000): Db {
  const mod = loadSqlite();
  const Ctor = (mod as unknown as { Database?: typeof SqliteNs.DatabaseSync }).Database ?? mod.DatabaseSync;
  return new Ctor(file, { readOnly: true, timeout: timeoutMs });
}

/** Runs fn inside BEGIN IMMEDIATE (single writer). Rolls back on any throw. */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

/** Startup self-check: FTS5 is compiled in. */
export function selfCheck(db: Db): void {
  try {
    db.exec('CREATE VIRTUAL TABLE temp.__fts5_probe USING fts5(x)');
  } catch {
    throw new Error(`inbox needs SQLite FTS5; this Node (${process.versions.node}) was built without it. Use Node >= ${MIN_NODE.join('.')}.`);
  }
  db.exec("INSERT INTO temp.__fts5_probe VALUES ('probe ok')");
  const row = db.prepare("SELECT count(*) AS c FROM temp.__fts5_probe WHERE __fts5_probe MATCH 'probe'").get() as { c: number };
  db.exec('DROP TABLE temp.__fts5_probe');
  if (row.c !== 1) throw new Error('FTS5 self-check failed');
}

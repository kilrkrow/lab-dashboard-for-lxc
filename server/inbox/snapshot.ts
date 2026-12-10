import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NO_DELETE_TABLES } from './schema.js';
import { type Db, openDbReadOnly } from './sqlite.js';

export const DATA_TABLES = [...NO_DELETE_TABLES, 'id_counters'] as const;

const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** Consistent snapshot of a live WAL database (never a raw file copy). */
export function snapshot(db: Db, dir: string, label: string, now: number): string {
  if (!/^[a-z0-9-]{1,40}$/.test(label)) throw new Error('snapshot label must be [a-z0-9-]');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `inbox-${stamp(now)}-${label}.db`);
  if (fs.existsSync(file)) throw new Error(`snapshot exists: ${path.basename(file)}`);
  db.prepare('VACUUM INTO ?').run(file);
  fs.chmodSync(file, 0o600);
  return file;
}

/**
 * Deploy backup: copies the database as it is now, WITHOUT running migrations, so a rollback can
 * restore exactly what the previous release used. Returns null when there is no database yet.
 */
export function backupRaw(dbFile: string, outFile: string): string | null {
  if (!fs.existsSync(dbFile)) return null;
  if (fs.existsSync(outFile)) throw new Error(`backup exists: ${path.basename(outFile)}`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
  const db = openDbReadOnly(dbFile);
  try { db.prepare('VACUUM INTO ?').run(outFile); } finally { db.close(); }
  fs.chmodSync(outFile, 0o600);
  const v = verifySnapshot(outFile);
  if (!v.ok) { fs.rmSync(outFile, { force: true }); throw new Error(`backup failed integrity check: ${v.integrity}`); }
  return outFile;
}

/** Keeps the newest `keep` snapshots; returns the removed file names. Never touches the live DB. */
export function prune(dir: string, keep = 14): string[] {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => /^inbox-\d{8}T\d{6}Z-[a-z0-9-]+\.db$/.test(f)).sort();
  const drop = files.slice(0, Math.max(0, files.length - keep));
  for (const f of drop) fs.rmSync(path.join(dir, f));
  return drop;
}

/**
 * The data tables this database actually has. A backup taken by a newer build before it
 * migrates (deploy step 2) is still on the older schema; counting or hashing a table it does
 * not have yet would fail. An older database's counts and hash stay the same as the older build's.
 */
export function presentTables(db: Db): string[] {
  const have = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
  return DATA_TABLES.filter((t) => have.has(t));
}

export function rowCounts(db: Db): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of presentTables(db)) out[t] = (db.prepare(`SELECT count(*) AS c FROM ${t}`).get() as { c: number }).c;
  return out;
}

/** SHA-256 over every row of every data table in a fixed order. */
export function contentHash(db: Db): string {
  const h = createHash('sha256');
  for (const t of presentTables(db)) {
    h.update(`#${t}\n`);
    for (const row of db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()) h.update(JSON.stringify(row) + '\n');
  }
  return h.digest('hex');
}

export interface Verified { ok: boolean; integrity: string; counts: Record<string, number>; hash: string }

/** Staged restore check: opens a snapshot read-only and reports counts and hash. */
export function verifySnapshot(file: string): Verified {
  const db = openDbReadOnly(file);
  try {
    const integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
    return { ok: integrity === 'ok', integrity, counts: rowCounts(db), hash: contentHash(db) };
  } finally { db.close(); }
}

/** Plain export: JSON of every data table, a readable Markdown rendering, and an attachments manifest. */
export function exportPlain(db: Db, outDir: string, now: number): { json: string; markdown: string; manifest: string; counts: Record<string, number> } {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const tables: Record<string, unknown[]> = {};
  for (const t of presentTables(db)) tables[t] = db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all();
  // Token hashes stay out of plain exports.
  if (tables.agent_tokens) tables.agent_tokens = (tables.agent_tokens as Array<Record<string, unknown>>).map((row) => {
    const rest = { ...row };
    delete rest.hash;
    return rest;
  });
  const counts = rowCounts(db);
  const json = path.join(outDir, 'inbox-export.json');
  fs.writeFileSync(json, JSON.stringify({ exported_at: new Date(now).toISOString(), counts, tables }, null, 2), { mode: 0o600 });
  const lines = [`# Inbox export ${new Date(now).toISOString()}`, ''];
  const items = tables.items as Array<Record<string, unknown>>;
  for (const m of items.filter((i) => i.kind === 'macro')) {
    lines.push(`## ${m.id} [${m.state}] P${m.priority} ${m.title}`);
    if (m.assignee) lines.push(`assignee: ${m.assignee}`);
    for (const c of items.filter((i) => i.parent_id === m.id)) lines.push(`- ${c.id} [${c.state}] P${c.priority} ${c.title}`);
    lines.push('');
  }
  const markdown = path.join(outDir, 'inbox-export.md');
  fs.writeFileSync(markdown, lines.join('\n'), { mode: 0o600 });
  const manifest = path.join(outDir, 'attachments-manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ attachments: [] }, null, 2), { mode: 0o600 });
  return { json, markdown, manifest, counts };
}

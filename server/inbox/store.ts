import fs from 'node:fs';
import path from 'node:path';
import { migrate } from './schema.js';
import { snapshot } from './snapshot.js';
import { type Db, openDb, selfCheck } from './sqlite.js';

export interface Store { db: Db; dataDir: string; dbFile: string; snapshotDir: string }

/** Refuses a data dir inside a web root or a build output folder. */
export function validateDataDir(dir: string | undefined, forbiddenRoots: string[] = ['/var/www']): string {
  if (!dir || !path.isAbsolute(dir)) throw new Error('INBOX_DATA_DIR must be an absolute path');
  const abs = path.resolve(dir);
  for (const root of forbiddenRoots) {
    const r = path.resolve(root);
    if (abs === r || abs.startsWith(r + path.sep)) throw new Error(`INBOX_DATA_DIR must be outside ${r}`);
  }
  if (abs.split(path.sep).some((seg) => seg === 'dist' || seg === 'dist-server' || seg === '.git')) {
    throw new Error('INBOX_DATA_DIR must be outside dist, dist-server and any git checkout');
  }
  return abs;
}

export function openStore(dataDir: string, now: () => number = Date.now, forbiddenRoots?: string[]): Store {
  const dir = validateDataDir(dataDir, forbiddenRoots);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* best effort: not the owner */ }
  const dbFile = path.join(dir, 'inbox.db');
  const snapshotDir = path.join(dir, 'snapshots');
  const db = openDb(dbFile);
  selfCheck(db);
  migrate(db, { snapshot: (label) => snapshot(db, snapshotDir, label, now()) });
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try { fs.chmodSync(f, 0o600); } catch { /* best effort: may not exist yet */ }
  }
  return { db, dataDir: dir, dbFile, snapshotDir };
}

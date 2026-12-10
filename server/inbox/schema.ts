import type { Db } from './sqlite.js';

/** Append-only tables: no UPDATE, no DELETE (FTS index tables are exempt). */
export const APPEND_ONLY_TABLES = [
  'revisions', 'notes', 'links', 'priority_history', 'assignment_history',
  'due_history', 'flag_history', 'audit', 'agents',
] as const;

/** V1 tables guarded against DELETE. V1's SQL is frozen, so later tables are added below. */
const NO_DELETE_TABLES_V1 = ['items', ...APPEND_ONLY_TABLES] as const;

/** Tables guarded against DELETE (B1). `items` and `agent_tokens` allow UPDATE of mutable columns only. */
export const NO_DELETE_TABLES = [...NO_DELETE_TABLES_V1, 'agent_tokens'] as const;

export interface Migration { version: number; name: string; sql: string }

const noDelete = (t: string) =>
  `CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, 'inbox: rows are never deleted'); END;`;
const noUpdate = (t: string) =>
  `CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, 'inbox: append-only table'); END;`;

const V1 = `
CREATE TABLE agents (
  name TEXT PRIMARY KEY CHECK (length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^a-z0-9-]*'),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE id_counters (
  pair TEXT PRIMARY KEY,
  last INTEGER NOT NULL
) STRICT;

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('macro', 'micro')),
  parent_id TEXT REFERENCES items(id),
  seq INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description TEXT NOT NULL DEFAULT '' CHECK (length(CAST(description AS BLOB)) <= 8192),
  state TEXT NOT NULL DEFAULT 'wip' CHECK (state IN ('wip', 'complete')),
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
  ready_by TEXT,
  ready_at INTEGER,
  assignee TEXT REFERENCES agents(name),
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
  due_at INTEGER,
  project TEXT,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  completed_by TEXT,
  attention_at INTEGER,
  seen_at INTEGER,
  snooze_until INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  CHECK ((kind = 'macro' AND parent_id IS NULL) OR (kind = 'micro' AND parent_id IS NOT NULL)),
  CHECK (kind = 'macro' OR due_at IS NULL),
  UNIQUE (parent_id, seq)
) STRICT;
CREATE INDEX items_parent ON items(parent_id);
CREATE INDEX items_state ON items(state, kind);

CREATE TRIGGER items_immutable BEFORE UPDATE OF id, kind, parent_id, seq, created_by, created_at ON items
BEGIN SELECT RAISE(ABORT, 'inbox: id, kind, parent and creator are immutable'); END;

CREATE TRIGGER items_no_micro_under_complete BEFORE INSERT ON items
WHEN NEW.kind = 'micro' AND (SELECT state FROM items WHERE id = NEW.parent_id) IS NOT 'wip'
BEGIN SELECT RAISE(ABORT, 'inbox: parent macro is not wip'); END;

CREATE TRIGGER items_parent_is_macro BEFORE INSERT ON items
WHEN NEW.kind = 'micro' AND (SELECT kind FROM items WHERE id = NEW.parent_id) IS NOT 'macro'
BEGIN SELECT RAISE(ABORT, 'inbox: parent must be a macro'); END;

CREATE TABLE revisions (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;

CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id),
  body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) BETWEEN 1 AND 32768),
  actor TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;

CREATE TABLE links (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id),
  url TEXT NOT NULL CHECK (url GLOB 'http://*' OR url GLOB 'https://*'),
  label TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;

CREATE TABLE priority_history (
  id INTEGER PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
  from_priority INTEGER, to_priority INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;

CREATE TABLE assignment_history (
  id INTEGER PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
  from_assignee TEXT, to_assignee TEXT, actor TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;

CREATE TABLE due_history (
  id INTEGER PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
  from_due INTEGER, to_due INTEGER, actor TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;

CREATE TABLE flag_history (
  id INTEGER PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
  ready INTEGER NOT NULL, reason TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;

CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  item_id TEXT,
  action TEXT NOT NULL,
  from_value TEXT,
  to_value TEXT,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX audit_item ON audit(item_id);

CREATE VIRTUAL TABLE search_fts USING fts5(item_id UNINDEXED, source UNINDEXED, body);

CREATE TRIGGER revisions_fts AFTER INSERT ON revisions BEGIN
  INSERT INTO search_fts(item_id, source, body) VALUES (NEW.item_id, 'revision', NEW.title || ' ' || NEW.description);
END;
CREATE TRIGGER notes_fts AFTER INSERT ON notes BEGIN
  INSERT INTO search_fts(item_id, source, body) VALUES (NEW.item_id, 'note', NEW.body);
END;
CREATE TRIGGER links_fts AFTER INSERT ON links BEGIN
  INSERT INTO search_fts(item_id, source, body) VALUES (NEW.item_id, 'link', NEW.url || ' ' || NEW.label);
END;

${NO_DELETE_TABLES_V1.map(noDelete).join('\n')}
${APPEND_ONLY_TABLES.map(noUpdate).join('\n')}
`;

/**
 * V2: agent bearer tokens. Only a SHA-256 of the 256-bit secret is stored. Rows are never
 * deleted; only revoked_at/revoked_by (once, one-way) and last_used_at may change.
 */
const V2 = `
CREATE TABLE agent_tokens (
  id TEXT PRIMARY KEY CHECK (length(id) = 12 AND id NOT GLOB '*[^0-9a-f]*'),
  agent TEXT NOT NULL REFERENCES agents(name),
  scope TEXT NOT NULL CHECK (scope IN ('read', 'write', 'planner')),
  hash TEXT NOT NULL CHECK (length(hash) = 64),
  label TEXT NOT NULL DEFAULT '' CHECK (length(label) <= 200),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT,
  last_used_at INTEGER
) STRICT;
CREATE INDEX agent_tokens_agent ON agent_tokens(agent);

CREATE TRIGGER agent_tokens_immutable BEFORE UPDATE OF id, agent, scope, hash, label, created_by, created_at ON agent_tokens
BEGIN SELECT RAISE(ABORT, 'inbox: token fields are immutable'); END;

CREATE TRIGGER agent_tokens_revoke_once BEFORE UPDATE OF revoked_at, revoked_by ON agent_tokens
WHEN OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL
BEGIN SELECT RAISE(ABORT, 'inbox: a token is revoked once and stays revoked'); END;

${noDelete('agent_tokens')}
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: 'data-core', sql: V1 },
  { version: 2, name: 'agent-tokens', sql: V2 },
];

export function schemaVersion(db: Db): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

export interface MigrateOptions {
  /** Called before each pending migration on a non-empty database. */
  snapshot?: (label: string) => void;
}

/** Forward-only migrations. A snapshot precedes each migration once the DB has data. */
export function migrate(db: Db, opts: MigrateOptions = {}, migrations: readonly Migration[] = MIGRATIONS): number[] {
  const applied: number[] = [];
  const newest = Math.max(0, ...migrations.map((m) => m.version));
  if (schemaVersion(db) > newest) {
    throw new Error(`inbox database schema v${schemaVersion(db)} is newer than this build (v${newest}); deploy a newer build or restore a snapshot`);
  }
  // A database created in this run has nothing worth a snapshot between its own migrations.
  const existed = schemaVersion(db) > 0;
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    const current = schemaVersion(db);
    if (m.version <= current) continue;
    if (m.version !== current + 1) throw new Error(`inbox migration gap: at ${current}, next is ${m.version}`);
    if (existed && opts.snapshot) opts.snapshot(`pre-migration-v${m.version}`);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(m.sql);
      db.exec(`PRAGMA user_version = ${m.version}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    applied.push(m.version);
  }
  return applied;
}

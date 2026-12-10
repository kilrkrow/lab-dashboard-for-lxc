/**
 * Agent bearer tokens: `ibx_<12 hex id>_<64 hex secret>`. Only SHA-256(secret) is stored
 * (the secret is 256 random bits, so a slow hash adds nothing). Issue and revoke are owner-only
 * and audited. A token maps to Actor { kind: 'agent', name, scope }; nothing else gives an
 * agent its identity.
 */
import { createHash, randomBytes } from 'node:crypto';
import { safeEqual } from './auth/store.js';
import { InboxError } from './errors.js';
import type { Actor, Scope } from './policy.js';
import { type Db, tx } from './sqlite.js';

export const TOKEN_RE = /^ibx_([0-9a-f]{12})_([0-9a-f]{64})$/;
export const SCOPES: readonly Scope[] = ['read', 'write', 'planner'];
/** last_used_at is written at most this often per token. */
export const TOUCH_MS = 60_000;

export interface TokenRow {
  id: string; agent: string; scope: Scope; label: string;
  created_by: string; created_at: number;
  revoked_at: number | null; revoked_by: string | null; last_used_at: number | null;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function audit(db: Db, at: number, actor: string, action: string, to: unknown): void {
  db.prepare('INSERT INTO audit (item_id, action, from_value, to_value, actor, at) VALUES (NULL, ?, NULL, ?, ?, ?)')
    .run(action, JSON.stringify(to), actor, at);
}

function requireOwner(actor: Actor): void {
  if (actor.kind !== 'owner') throw new InboxError('forbidden', 'only the owner manages tokens');
}

export function isScope(v: unknown): v is Scope {
  return typeof v === 'string' && (SCOPES as readonly string[]).includes(v);
}

/**
 * Issues a token and returns it with its row. The full token is returned only here.
 * Registers the agent name first if it is new (`registered: true`).
 */
export function issueToken(db: Db, now: number, owner: Actor, agent: string, scope: unknown, label = ''): { token: string; row: TokenRow; registered: boolean } {
  requireOwner(owner);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(agent)) throw new InboxError('invalid_input', 'agent names are lowercase letters, digits and hyphens');
  if (!isScope(scope)) throw new InboxError('invalid_input', `scope must be one of ${SCOPES.join(', ')}`);
  if (typeof label !== 'string' || label.length > 200) throw new InboxError('invalid_input', 'label must be at most 200 characters');
  return tx(db, () => {
    let registered = false;
    if (!db.prepare('SELECT 1 FROM agents WHERE name = ?').get(agent)) {
      db.prepare('INSERT INTO agents (name, created_by, created_at) VALUES (?, ?, ?)').run(agent, owner.name, now);
      audit(db, now, owner.name, 'register_agent', agent);
      registered = true;
    }
    let id = randomBytes(6).toString('hex');
    while (db.prepare('SELECT 1 FROM agent_tokens WHERE id = ?').get(id)) id = randomBytes(6).toString('hex');
    const secret = randomBytes(32).toString('hex');
    db.prepare('INSERT INTO agent_tokens (id, agent, scope, hash, label, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, agent, scope, sha(secret), label, owner.name, now);
    audit(db, now, owner.name, 'token_issue', { id, agent, scope });
    return { token: `ibx_${id}_${secret}`, row: getToken(db, id)!, registered };
  });
}

export function getToken(db: Db, id: string): TokenRow | undefined {
  return db.prepare('SELECT id, agent, scope, label, created_by, created_at, revoked_at, revoked_by, last_used_at FROM agent_tokens WHERE id = ?').get(id) as TokenRow | undefined;
}

export function listTokens(db: Db): TokenRow[] {
  return db.prepare('SELECT id, agent, scope, label, created_by, created_at, revoked_at, revoked_by, last_used_at FROM agent_tokens ORDER BY created_at, id').all() as unknown as TokenRow[];
}

/** Revokes one token by id. Revoking an already revoked token is an error (nothing changes). */
export function revokeToken(db: Db, now: number, owner: Actor, id: string): TokenRow {
  requireOwner(owner);
  return tx(db, () => {
    const row = getToken(db, id);
    if (!row) throw new InboxError('not_found', 'no token with that id');
    if (row.revoked_at !== null) throw new InboxError('invalid_state', 'token is already revoked');
    db.prepare('UPDATE agent_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(now, owner.name, id);
    audit(db, now, owner.name, 'token_revoke', { id, agent: row.agent });
    return getToken(db, id)!;
  });
}

/** Revokes every live token of an agent. Returns the revoked ids. */
export function revokeAgentTokens(db: Db, now: number, owner: Actor, agent: string): string[] {
  requireOwner(owner);
  return tx(db, () => {
    const ids = (db.prepare('SELECT id FROM agent_tokens WHERE agent = ? AND revoked_at IS NULL ORDER BY id').all(agent) as Array<{ id: string }>).map((r) => r.id);
    for (const id of ids) {
      db.prepare('UPDATE agent_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(now, owner.name, id);
      audit(db, now, owner.name, 'token_revoke', { id, agent });
    }
    return ids;
  });
}

/** Maps a presented token to its agent actor, or null if it is malformed, unknown or revoked. */
export function authenticate(db: Db, now: number, presented: unknown): (Actor & { kind: 'agent'; tokenId: string }) | null {
  if (typeof presented !== 'string') return null;
  const m = TOKEN_RE.exec(presented);
  if (!m) return null;
  const row = db.prepare('SELECT agent, scope, hash, revoked_at, last_used_at FROM agent_tokens WHERE id = ?').get(m[1]) as
    { agent: string; scope: Scope; hash: string; revoked_at: number | null; last_used_at: number | null } | undefined;
  // Compare even when the id is unknown, so timing does not reveal which ids exist.
  const ok = safeEqual(sha(m[2]), row?.hash ?? '0'.repeat(64));
  if (!row || !ok || row.revoked_at !== null) return null;
  if (row.last_used_at === null || now - row.last_used_at >= TOUCH_MS) {
    try { db.prepare('UPDATE agent_tokens SET last_used_at = ? WHERE id = ?').run(now, m[1]); } catch { /* busy: skip, not critical */ }
  }
  return { kind: 'agent', name: row.agent, scope: row.scope, tokenId: m[1] };
}

/** Pulls the token out of `Authorization: Bearer <token>`. undefined = no bearer header at all. */
export function bearerFrom(header: string | string[] | undefined): string | undefined {
  const h = Array.isArray(header) ? header[0] : header;
  if (!h) return undefined;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(h);
  return m ? m[1] : '';
}

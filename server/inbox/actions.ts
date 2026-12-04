/**
 * Inbox data-core actions. Every action checks the R1 transition table, takes the
 * exact canonical id, requires an expected version for field and state changes,
 * runs in a single-writer transaction, and writes exactly one audit row per change.
 * Identity comes only from the Actor value (later: the session or the token).
 */
import { InboxError } from './errors.js';
import { MAX_MACRO_NUMBER, MAX_MICROS, microWord, parseId, randomWordPair, suggest } from './ids.js';
import { type Action, type Actor, ruleFor } from './policy.js';
import { type Db, tx } from './sqlite.js';

export interface Ctx {
  db: Db;
  now: () => number;
  /** Test hook for macro word selection. */
  rand?: (n: number) => number;
}

export interface Item {
  id: string; kind: 'macro' | 'micro'; parent_id: string | null; seq: number;
  title: string; description: string; state: 'wip' | 'complete';
  ready: number; ready_by: string | null; ready_at: number | null;
  assignee: string | null; priority: number; due_at: number | null; project: string | null;
  created_by: string; created_at: number; updated_at: number;
  completed_at: number | null; completed_by: string | null;
  attention_at: number | null; seen_at: number | null; snooze_until: number | null;
  version: number;
}

export const RATE = { macrosPerHour: 10, flagsPerHour: 20 } as const;

function rateLimit(db: Db, at: number, actor: Actor, action: string, max: number): void {
  if (actor.kind !== 'agent') return;
  const n = (db.prepare('SELECT count(*) AS c FROM audit WHERE actor = ? AND action = ? AND at > ?').get(actor.name, action, at - 3_600_000) as { c: number }).c;
  if (n >= max) throw new InboxError('limit', `${action}: at most ${max} per hour per agent`);
}

export const LIMITS = { title: 200, description: 8192, note: 32768, label: 200, reason: 200, project: 64 } as const;

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

// ─── helpers ──────────────────────────────────────────────────────────────────

export function getItem(db: Db, id: string): Item | undefined {
  return db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Item | undefined;
}

/** Byte-exact id lookup. Anything else is refused with up to three suggestions. */
export function requireExact(db: Db, raw: unknown, kind?: 'macro' | 'micro'): Item {
  const parsed = parseId(raw);
  const item = parsed ? getItem(db, parsed.id) : undefined;
  if (!parsed || !item || (kind && item.kind !== kind)) {
    const ids = (db.prepare('SELECT id FROM items').all() as Array<{ id: string }>).map((r) => r.id);
    const suggestions = suggest(String(raw ?? ''), kind ? ids.filter((i) => (parseId(i)?.kind) === kind) : ids);
    throw new InboxError('bad_id', `no ${kind ?? 'item'} with exactly that id`, { suggestions });
  }
  return item;
}

function audit(db: Db, at: number, actor: Actor, action: string, item: string | null, from: unknown, to: unknown): void {
  const s = (v: unknown) => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v));
  db.prepare('INSERT INTO audit (item_id, action, from_value, to_value, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(item, action, s(from), s(to), actor.name, at);
}

function deny(action: Action, actor: Actor, why = 'not allowed for this credential'): never {
  throw new InboxError('forbidden', `${action}: ${why}`, { action, actor: actor.name });
}

function allowOrDeny(action: Action, actor: Actor, cond: (rule: string) => boolean): void {
  const rule = ruleFor(action, actor);
  if (rule === 'no') deny(action, actor);
  if (rule !== 'yes' && !cond(rule)) deny(action, actor, `requires ${rule}`);
}

function checkVersion(item: Item, expected: unknown): void {
  if (typeof expected !== 'number' || !Number.isInteger(expected)) {
    throw new InboxError('invalid_input', 'expectedVersion is required', { current: item.version });
  }
  if (expected !== item.version) {
    throw new InboxError('stale_version', 'item changed since you read it', { current: item.version });
  }
}

function requireWip(item: Item, action: string): void {
  if (item.state !== 'wip') throw new InboxError('invalid_state', `${action}: item is complete`, { id: item.id });
}

function text(v: unknown, field: string, max: number, opts: { min?: number; bytes?: boolean } = {}): string {
  if (typeof v !== 'string') throw new InboxError('invalid_input', `${field} must be a string`);
  const len = opts.bytes ? bytes(v) : v.length;
  if (len < (opts.min ?? 0) || len > max) throw new InboxError('limit', `${field} must be ${opts.min ?? 0}-${max} ${opts.bytes ? 'bytes' : 'characters'}`);
  return v;
}

function priorityOf(v: unknown): number {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 3) return v;
  if (typeof v === 'string' && /^P[0-3]$/.test(v)) return Number(v[1]);
  throw new InboxError('invalid_input', 'priority must be P0-P3');
}

/** Absolute time with an explicit offset (Z or +hh:mm). Returns epoch ms. */
export function parseDue(v: unknown): number {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    throw new InboxError('invalid_input', 'due_at must be an ISO 8601 time with an offset, e.g. 2026-12-04T23:00:00-08:00');
  }
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) throw new InboxError('invalid_input', 'due_at is not a valid time');
  return ms;
}

function requireAgent(db: Db, name: unknown): string {
  if (typeof name !== 'string' || !db.prepare('SELECT 1 FROM agents WHERE name = ?').get(name)) {
    throw new InboxError('invalid_input', 'assignee must be a registered agent name');
  }
  return name;
}

function bump(db: Db, id: string, at: number, set: string, params: Array<string | number | null>): void {
  db.prepare(`UPDATE items SET ${set}, updated_at = ?, version = version + 1 WHERE id = ?`).run(...params, at, id);
}

function clearFlag(db: Db, at: number, actor: Actor, item: Item, reason: string): void {
  if (!item.ready) return;
  db.prepare('UPDATE items SET ready = 0, ready_by = NULL, ready_at = NULL, updated_at = ?, version = version + 1 WHERE id = ?').run(at, item.id);
  db.prepare('INSERT INTO flag_history (item_id, ready, reason, actor, at) VALUES (?, 0, ?, ?, ?)').run(item.id, reason, actor.name, at);
  audit(db, at, actor, 'unflag_ready', item.id, 1, { ready: 0, reason });
}

const microCount = (db: Db, macro: string) =>
  (db.prepare('SELECT count(*) AS c FROM items WHERE parent_id = ?').get(macro) as { c: number }).c;
const openMicros = (db: Db, macro: string) =>
  (db.prepare("SELECT id FROM items WHERE parent_id = ? AND state = 'wip' ORDER BY seq").all(macro) as Array<{ id: string }>).map((r) => r.id);

function rejectForgedIdentity(input: Record<string, unknown>): void {
  for (const k of ['as', 'actor', 'agent', 'agent_name', 'agentName', 'created_by', 'by']) {
    if (k in input) throw new InboxError('invalid_input', `identity comes from the credential; "${k}" is not accepted`);
  }
}

// ─── agents (owner) ───────────────────────────────────────────────────────────

export function registerAgent(ctx: Ctx, actor: Actor, name: string): void {
  if (actor.kind !== 'owner') deny('assign', actor, 'only the owner registers agent names');
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new InboxError('invalid_input', 'agent names are lowercase letters, digits and hyphens');
  const at = ctx.now();
  tx(ctx.db, () => {
    if (ctx.db.prepare('SELECT 1 FROM agents WHERE name = ?').get(name)) throw new InboxError('conflict', 'agent already registered');
    ctx.db.prepare('INSERT INTO agents (name, created_by, created_at) VALUES (?, ?, ?)').run(name, actor.name, at);
    audit(ctx.db, at, actor, 'register_agent', null, null, name);
  });
}

// ─── create ───────────────────────────────────────────────────────────────────

export interface CreateMacroInput {
  title: unknown; description?: unknown; due_at?: unknown; project?: unknown; priority?: unknown;
  [k: string]: unknown;
}

export function createMacro(ctx: Ctx, actor: Actor, input: CreateMacroInput, forcedId?: string): Item {
  rejectForgedIdentity(input);
  allowOrDeny('create_macro', actor, () => false);
  const title = text(input.title, 'title', LIMITS.title, { min: 1 });
  const description = input.description === undefined ? '' : text(input.description, 'description', LIMITS.description, { bytes: true });
  const due = input.due_at === undefined || input.due_at === null ? null : parseDue(input.due_at);
  const project = input.project === undefined || input.project === null ? null : text(input.project, 'project', LIMITS.project, { min: 1 });
  let priority = 2;
  if (input.priority !== undefined) priority = priorityOf(input.priority);
  if (actor.kind === 'agent' && actor.scope === 'write' && priority < 2) {
    throw new InboxError('forbidden', 'create_macro: agent-created macros are P2 or P3');
  }
  const at = ctx.now();
  return tx(ctx.db, () => {
    rateLimit(ctx.db, at, actor, 'create_macro', RATE.macrosPerHour);
    let id = forcedId;
    if (id !== undefined) {
      if (parseId(id)?.kind !== 'macro') throw new InboxError('bad_id', 'forced id must be a macro id');
      if (getItem(ctx.db, id)) throw new InboxError('conflict', 'id already exists');
    } else {
      for (let attempt = 0; attempt < 50 && id === undefined; attempt++) {
        const [a, b] = randomWordPair(ctx.rand);
        const pair = `${a}-${b}`;
        const row = ctx.db.prepare('SELECT last FROM id_counters WHERE pair = ?').get(pair) as { last: number } | undefined;
        const next = (row?.last ?? 0) + 1;
        if (next > MAX_MACRO_NUMBER) continue;
        ctx.db.prepare('INSERT INTO id_counters (pair, last) VALUES (?, ?) ON CONFLICT(pair) DO UPDATE SET last = excluded.last').run(pair, next);
        const candidate = `${pair}-${next}`;
        if (!getItem(ctx.db, candidate)) id = candidate;
      }
      if (id === undefined) throw new InboxError('conflict', 'could not allocate a macro id');
    }
    const ownerMade = actor.kind === 'owner';
    ctx.db.prepare(`INSERT INTO items (id, kind, title, description, priority, due_at, project, created_by, created_at, updated_at, attention_at, seen_at)
      VALUES (?, 'macro', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, title, description, priority, due, project, actor.name, at, at, at, ownerMade ? at : null);
    ctx.db.prepare('INSERT INTO revisions (item_id, title, description, actor, at) VALUES (?, ?, ?, ?, ?)').run(id, title, description, actor.name, at);
    audit(ctx.db, at, actor, 'create_macro', id, null, { title, priority, due_at: due, project });
    return getItem(ctx.db, id)!;
  });
}

export interface CreateMicroInput {
  parent: unknown; title: unknown; description?: unknown; priority?: unknown; assignee?: unknown;
  [k: string]: unknown;
}

export function createMicro(ctx: Ctx, actor: Actor, input: CreateMicroInput): Item {
  rejectForgedIdentity(input);
  allowOrDeny('create_micro', actor, () => false);
  const title = text(input.title, 'title', LIMITS.title, { min: 1 });
  const description = input.description === undefined ? '' : text(input.description, 'description', LIMITS.description, { bytes: true });
  const priority = input.priority === undefined ? 2 : priorityOf(input.priority);
  const at = ctx.now();
  return tx(ctx.db, () => {
    const parent = requireExact(ctx.db, input.parent, 'macro');
    if (parent.state !== 'wip') throw new InboxError('invalid_state', 'create_micro: the macro is complete; re-open it first', { id: parent.id });
    const assignee = input.assignee === undefined || input.assignee === null ? null : requireAgent(ctx.db, input.assignee);
    const seq = microCount(ctx.db, parent.id);
    const word = microWord(seq);
    if (seq >= MAX_MICROS || !word) throw new InboxError('limit', `a macro holds at most ${MAX_MICROS} micros; open a new macro`);
    const id = `${parent.id}-${word}`;
    ctx.db.prepare(`INSERT INTO items (id, kind, parent_id, seq, title, description, priority, assignee, created_by, created_at, updated_at, seen_at)
      VALUES (?, 'micro', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, parent.id, seq, title, description, priority, assignee, actor.name, at, at, actor.kind === 'owner' ? at : null);
    ctx.db.prepare('INSERT INTO revisions (item_id, title, description, actor, at) VALUES (?, ?, ?, ?, ?)').run(id, title, description, actor.name, at);
    audit(ctx.db, at, actor, 'create_micro', id, null, { parent: parent.id, title, priority, assignee });
    // A new wip micro under a flagged macro clears the macro's flag.
    clearFlag(ctx.db, at, actor, parent, 'new wip micro');
    return getItem(ctx.db, id)!;
  });
}

// ─── state (owner only) ───────────────────────────────────────────────────────

export interface CompleteOptions { cascade?: { openMicros: number } }

export function complete(ctx: Ctx, actor: Actor, rawId: unknown, expectedVersion: unknown, opts: CompleteOptions = {}): Item {
  allowOrDeny('complete', actor, () => false);
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    checkVersion(item, expectedVersion);
    requireWip(item, 'complete');
    const finish = (it: Item) => {
      clearFlag(ctx.db, at, actor, it, 'complete');
      bump(ctx.db, it.id, at, "state = 'complete', completed_at = ?, completed_by = ?", [at, actor.name]);
      audit(ctx.db, at, actor, 'complete', it.id, 'wip', 'complete');
    };
    if (item.kind === 'macro') {
      const open = openMicros(ctx.db, item.id);
      if (open.length > 0) {
        if (!opts.cascade || opts.cascade.openMicros !== open.length) {
          throw new InboxError('invalid_state', `complete: ${open.length} micros are still wip; confirm the cascade`, { openMicros: open });
        }
        for (const mid of open) finish(getItem(ctx.db, mid)!);
      }
    }
    finish(getItem(ctx.db, item.id)!);
    return getItem(ctx.db, item.id)!;
  });
}

export function reopen(ctx: Ctx, actor: Actor, rawId: unknown, expectedVersion: unknown): Item {
  allowOrDeny('reopen', actor, () => false);
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    checkVersion(item, expectedVersion);
    if (item.state !== 'complete') throw new InboxError('invalid_state', 'reopen: item is already wip');
    const back = (it: Item) => {
      clearFlag(ctx.db, at, actor, it, 'reopen');
      bump(ctx.db, it.id, at, "state = 'wip', completed_at = NULL, completed_by = NULL", []);
      audit(ctx.db, at, actor, 'reopen', it.id, 'complete', 'wip');
    };
    if (item.kind === 'micro') {
      const parent = getItem(ctx.db, item.parent_id!)!;
      if (parent.state === 'complete') back(parent);
    }
    back(item);
    return getItem(ctx.db, item.id)!;
  });
}

// ─── flag ─────────────────────────────────────────────────────────────────────

export function flagReady(ctx: Ctx, actor: Actor, rawId: unknown, expectedVersion: unknown): Item {
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('flag_ready', actor, () => item.assignee === actor.name);
    checkVersion(item, expectedVersion);
    requireWip(item, 'flag_ready');
    if (item.ready) throw new InboxError('invalid_state', 'flag_ready: already flagged');
    rateLimit(ctx.db, at, actor, 'flag_ready', RATE.flagsPerHour);
    bump(ctx.db, item.id, at, 'ready = 1, ready_by = ?, ready_at = ?, attention_at = ?', [actor.name, at, at]);
    ctx.db.prepare('INSERT INTO flag_history (item_id, ready, reason, actor, at) VALUES (?, 1, ?, ?, ?)').run(item.id, 'flag', actor.name, at);
    audit(ctx.db, at, actor, 'flag_ready', item.id, 0, 1);
    return getItem(ctx.db, item.id)!;
  });
}

export function unflagReady(ctx: Ctx, actor: Actor, rawId: unknown, expectedVersion: unknown): Item {
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('unflag_ready', actor, (rule) => rule === 'any_wip' ? item.state === 'wip' : item.ready_by === actor.name);
    checkVersion(item, expectedVersion);
    requireWip(item, 'unflag_ready');
    if (!item.ready) throw new InboxError('invalid_state', 'unflag_ready: not flagged');
    bump(ctx.db, item.id, at, 'ready = 0, ready_by = NULL, ready_at = NULL', []);
    ctx.db.prepare('INSERT INTO flag_history (item_id, ready, reason, actor, at) VALUES (?, 0, ?, ?, ?)').run(item.id, actor.kind === 'owner' ? 'send back' : 'unflag', actor.name, at);
    audit(ctx.db, at, actor, 'unflag_ready', item.id, 1, 0);
    return getItem(ctx.db, item.id)!;
  });
}

// ─── assignment ───────────────────────────────────────────────────────────────

export function claim(ctx: Ctx, actor: Actor, rawId: unknown, expectedVersion: unknown): Item {
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('claim', actor, () => false);
    requireAgent(ctx.db, actor.name);
    requireWip(item, 'claim');
    if (item.assignee !== null) throw new InboxError('conflict', `already assigned to ${item.assignee}`, { holder: item.assignee });
    checkVersion(item, expectedVersion);
    // Compare-and-set: exactly one claimant wins even without the transaction.
    const res = ctx.db.prepare('UPDATE items SET assignee = ?, updated_at = ?, version = version + 1 WHERE id = ? AND assignee IS NULL AND version = ?')
      .run(actor.name, at, item.id, item.version);
    if (res.changes !== 1) {
      const now = getItem(ctx.db, item.id)!;
      throw new InboxError('conflict', `already assigned to ${now.assignee}`, { holder: now.assignee });
    }
    ctx.db.prepare('INSERT INTO assignment_history (item_id, from_assignee, to_assignee, actor, at) VALUES (?, NULL, ?, ?, ?)').run(item.id, actor.name, actor.name, at);
    audit(ctx.db, at, actor, 'claim', item.id, null, actor.name);
    return getItem(ctx.db, item.id)!;
  });
}

export function release(ctx: Ctx, actor: Actor, rawId: unknown, expectedVersion: unknown): Item {
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('release', actor, (rule) => rule === 'any_wip' ? item.state === 'wip' : item.assignee === actor.name);
    checkVersion(item, expectedVersion);
    requireWip(item, 'release');
    if (item.assignee === null) throw new InboxError('invalid_state', 'release: not assigned');
    // Becoming an unassigned zero-micro macro is a new attention event (badge reason b).
    const attention = item.kind === 'macro' && microCount(ctx.db, item.id) === 0 ? at : item.attention_at;
    bump(ctx.db, item.id, at, 'assignee = NULL, attention_at = ?', [attention]);
    ctx.db.prepare('INSERT INTO assignment_history (item_id, from_assignee, to_assignee, actor, at) VALUES (?, ?, NULL, ?, ?)').run(item.id, item.assignee, actor.name, at);
    audit(ctx.db, at, actor, 'release', item.id, item.assignee, null);
    return getItem(ctx.db, item.id)!;
  });
}

export function assign(ctx: Ctx, actor: Actor, rawId: unknown, assignee: unknown, expectedVersion: unknown): Item {
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('assign', actor, () => false);
    checkVersion(item, expectedVersion);
    requireWip(item, 'assign');
    const to = assignee === null ? null : requireAgent(ctx.db, assignee);
    if (to === item.assignee) throw new InboxError('invalid_state', 'assign: no change');
    if (to !== null) clearFlag(ctx.db, at, actor, item, 'reassign');
    const attention = to === null && item.kind === 'macro' && microCount(ctx.db, item.id) === 0 ? at : item.attention_at;
    bump(ctx.db, item.id, at, 'assignee = ?, attention_at = ?', [to, attention]);
    ctx.db.prepare('INSERT INTO assignment_history (item_id, from_assignee, to_assignee, actor, at) VALUES (?, ?, ?, ?, ?)').run(item.id, item.assignee, to, actor.name, at);
    audit(ctx.db, at, actor, 'assign', item.id, item.assignee, to);
    return getItem(ctx.db, item.id)!;
  });
}

// ─── fields ───────────────────────────────────────────────────────────────────

export function setPriority(ctx: Ctx, actor: Actor, rawId: unknown, priority: unknown, expectedVersion: unknown, reason: unknown = ''): Item {
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('set_priority', actor, () => false);
    checkVersion(item, expectedVersion);
    requireWip(item, 'set_priority');
    const p = priorityOf(priority);
    const why = text(reason, 'reason', LIMITS.reason);
    bump(ctx.db, item.id, at, 'priority = ?', [p]);
    ctx.db.prepare('INSERT INTO priority_history (item_id, from_priority, to_priority, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?)').run(item.id, item.priority, p, why, actor.name, at);
    audit(ctx.db, at, actor, 'set_priority', item.id, item.priority, p);
    return getItem(ctx.db, item.id)!;
  });
}

/** Set, change or clear (null) a macro's due time. Write tokens may only set it at creation. */
export function setDue(ctx: Ctx, actor: Actor, rawId: unknown, due: unknown, expectedVersion: unknown): Item {
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('set_due', actor, () => false);
    if (item.kind !== 'macro') throw new InboxError('invalid_input', 'set_due: only macros have a due time');
    checkVersion(item, expectedVersion);
    requireWip(item, 'set_due');
    const to = due === null ? null : parseDue(due);
    bump(ctx.db, item.id, at, 'due_at = ?', [to]);
    ctx.db.prepare('INSERT INTO due_history (item_id, from_due, to_due, actor, at) VALUES (?, ?, ?, ?, ?)').run(item.id, item.due_at, to, actor.name, at);
    audit(ctx.db, at, actor, to === null ? 'clear_due' : 'set_due', item.id, item.due_at, to);
    return getItem(ctx.db, item.id)!;
  });
}

export function editItem(ctx: Ctx, actor: Actor, rawId: unknown, input: { title?: unknown; description?: unknown; [k: string]: unknown }, expectedVersion: unknown): Item {
  rejectForgedIdentity(input);
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    allowOrDeny('edit', actor, () => item.created_by === actor.name);
    checkVersion(item, expectedVersion);
    const title = input.title === undefined ? item.title : text(input.title, 'title', LIMITS.title, { min: 1 });
    const description = input.description === undefined ? item.description : text(input.description, 'description', LIMITS.description, { bytes: true });
    if (title === item.title && description === item.description) throw new InboxError('invalid_state', 'edit: no change');
    bump(ctx.db, item.id, at, 'title = ?, description = ?', [title, description]);
    ctx.db.prepare('INSERT INTO revisions (item_id, title, description, actor, at) VALUES (?, ?, ?, ?, ?)').run(item.id, title, description, actor.name, at);
    audit(ctx.db, at, actor, 'edit', item.id, { title: item.title }, { title });
    return getItem(ctx.db, item.id)!;
  });
}

// ─── appends (no version needed; allowed on complete items) ───────────────────

export function addNote(ctx: Ctx, actor: Actor, rawId: unknown, body: unknown): number {
  allowOrDeny('add_note', actor, () => false);
  const b = text(body, 'note', LIMITS.note, { min: 1, bytes: true });
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    const r = ctx.db.prepare('INSERT INTO notes (item_id, body, actor, at) VALUES (?, ?, ?, ?)').run(item.id, b, actor.name, at);
    audit(ctx.db, at, actor, 'add_note', item.id, null, { note: Number(r.lastInsertRowid) });
    return Number(r.lastInsertRowid);
  });
}

export function addLink(ctx: Ctx, actor: Actor, rawId: unknown, url: unknown, label: unknown = ''): number {
  allowOrDeny('add_link', actor, () => false);
  const u = text(url, 'url', 2048, { min: 1 });
  let parsed: URL;
  try { parsed = new URL(u); } catch { throw new InboxError('invalid_input', 'url is not a valid URL'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new InboxError('invalid_input', 'only http and https links are accepted');
  const l = text(label, 'label', LIMITS.label);
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    const r = ctx.db.prepare('INSERT INTO links (item_id, url, label, actor, at) VALUES (?, ?, ?, ?, ?)').run(item.id, parsed.href, l, actor.name, at);
    audit(ctx.db, at, actor, 'add_link', item.id, null, parsed.href);
    return Number(r.lastInsertRowid);
  });
}

// ─── seen / acknowledge / snooze (owner only; drives the badge in S2) ────────

export function markSeen(ctx: Ctx, actor: Actor, rawId: unknown, snoozeDays: 0 | 1 | 7 = 0): Item {
  allowOrDeny('seen', actor, () => false);
  const at = ctx.now();
  return tx(ctx.db, () => {
    const item = requireExact(ctx.db, rawId);
    const until = snoozeDays ? at + snoozeDays * 86_400_000 : null;
    ctx.db.prepare('UPDATE items SET seen_at = ?, snooze_until = ? WHERE id = ?').run(at, until, item.id);
    audit(ctx.db, at, actor, snoozeDays ? 'snooze' : 'seen', item.id, null, snoozeDays || null);
    return getItem(ctx.db, item.id)!;
  });
}

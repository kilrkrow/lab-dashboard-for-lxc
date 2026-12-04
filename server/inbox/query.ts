import type { Item } from './actions.js';
import type { Db } from './sqlite.js';
import { suggest } from './ids.js';

export type View = 'wip' | 'complete' | 'all';

export interface ListFilter {
  view?: View;
  assignee?: string | 'unassigned';
  priority?: number[];
  project?: string | null;
  ready?: boolean;
  needsPlanning?: boolean;
  parentId?: string;
  kind?: 'macro' | 'micro';
}

export interface Listed extends Item { overdue: boolean; needs_planning: boolean; micro_count: number }

/** Ordering within a view: priority (P0 first), then due (soonest, none last), then created time. */
export function compareItems(a: Item, b: Item): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const da = a.due_at ?? Number.POSITIVE_INFINITY;
  const dbb = b.due_at ?? Number.POSITIVE_INFINITY;
  if (da !== dbb) return da < dbb ? -1 : 1;
  if (a.created_at !== b.created_at) return a.created_at - b.created_at;
  return a.id.localeCompare(b.id);
}

/** Micros under a macro: wip first, then priority, then id order. */
export function compareMicros(a: Item, b: Item): number {
  if (a.state !== b.state) return a.state === 'wip' ? -1 : 1;
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.seq - b.seq;
}

export const isOverdue = (it: Item, now: number) =>
  it.kind === 'macro' && it.state === 'wip' && it.due_at !== null && it.due_at < now;

export function listItems(db: Db, now: number, f: ListFilter = {}): Listed[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  const view = f.view ?? 'wip';
  if (view !== 'all') { where.push('i.state = ?'); params.push(view); }
  if (f.kind) { where.push('i.kind = ?'); params.push(f.kind); } else if (!f.parentId) { where.push("i.kind = 'macro'"); }
  if (f.parentId) { where.push('i.parent_id = ?'); params.push(f.parentId); }
  if (f.assignee === 'unassigned') where.push('i.assignee IS NULL');
  else if (f.assignee) { where.push('i.assignee = ?'); params.push(f.assignee); }
  if (f.priority?.length) { where.push(`i.priority IN (${f.priority.map(() => '?').join(',')})`); params.push(...f.priority); }
  if (f.project === null) where.push('i.project IS NULL');
  else if (f.project) { where.push('i.project = ?'); params.push(f.project); }
  if (f.ready !== undefined) { where.push('i.ready = ?'); params.push(f.ready ? 1 : 0); }
  const sql = `SELECT i.*, (SELECT count(*) FROM items c WHERE c.parent_id = i.id) AS micro_count FROM items i
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  let rows = (db.prepare(sql).all(...params) as unknown as Array<Item & { micro_count: number }>).map((r) => ({
    ...r,
    overdue: isOverdue(r, now),
    needs_planning: r.kind === 'macro' && r.state === 'wip' && r.micro_count === 0,
  }));
  if (f.needsPlanning !== undefined) rows = rows.filter((r) => r.needs_planning === f.needsPlanning);
  return rows.sort(f.parentId ? compareMicros : compareItems);
}

/** FTS phrase-safe query: every token quoted. */
function ftsQuery(q: string): string {
  const toks = q.match(/[\p{L}\p{N}]+/gu) ?? [];
  return toks.map((t) => `"${t}"`).join(' ');
}

export interface SearchResult { ids: string[]; suggestions: string[] }

/** Read-only search across all views by default. Fuzzy suggestions live here only. */
export function search(db: Db, q: string, view: View = 'all'): SearchResult {
  const ids = new Set<string>();
  const exact = db.prepare('SELECT id FROM items WHERE id = ?').get(q.trim()) as { id: string } | undefined;
  if (exact) ids.add(exact.id);
  const fq = ftsQuery(q);
  if (fq) {
    for (const r of db.prepare('SELECT DISTINCT item_id FROM search_fts WHERE search_fts MATCH ?').all(fq) as Array<{ item_id: string }>) ids.add(r.item_id);
  }
  let out = [...ids];
  if (view !== 'all') {
    const keep = new Set((db.prepare('SELECT id FROM items WHERE state = ?').all(view) as Array<{ id: string }>).map((r) => r.id));
    out = out.filter((i) => keep.has(i));
  }
  const all = (db.prepare('SELECT id FROM items').all() as Array<{ id: string }>).map((r) => r.id);
  return { ids: out.sort(), suggestions: suggest(q, all) };
}

// ─── badge (R3) ───────────────────────────────────────────────────────────────

export type BadgeReason = 'ready' | 'needs_planning';
export interface BadgeEntry { id: string; reason: BadgeReason; by: string | null; at: number | null }

/**
 * Items that need the owner: (a) a wip item flagged ready for review, or (b) an unassigned
 * wip macro with zero micros. Counted only if its attention event is newer than seen_at, or
 * a snooze has expired. Overdue is never a reason. Opening the panel changes nothing here.
 */
export function computeBadge(db: Db, now: number): { count: number; items: BadgeEntry[] } {
  const rows = db.prepare(`SELECT i.id, i.kind, i.ready, i.ready_by, i.ready_at, i.assignee, i.created_by, i.attention_at,
      i.seen_at, i.snooze_until, (SELECT count(*) FROM items c WHERE c.parent_id = i.id) AS micro_count
    FROM items i WHERE i.state = 'wip' AND (i.ready = 1 OR (i.kind = 'macro' AND i.assignee IS NULL))`).all() as Array<{
      id: string; kind: string; ready: number; ready_by: string | null; ready_at: number | null; assignee: string | null;
      created_by: string; attention_at: number | null; seen_at: number | null; snooze_until: number | null; micro_count: number }>;
  const items: BadgeEntry[] = [];
  for (const r of rows) {
    const planning = r.kind === 'macro' && r.assignee === null && r.micro_count === 0;
    if (!r.ready && !planning) continue;
    const attention = r.attention_at ?? 0;
    const seenOk = r.seen_at !== null && attention <= r.seen_at;
    const snoozeExpired = r.snooze_until !== null && now >= r.snooze_until;
    if (seenOk && !snoozeExpired) continue;
    items.push(r.ready
      ? { id: r.id, reason: 'ready', by: r.ready_by, at: r.ready_at }
      : { id: r.id, reason: 'needs_planning', by: r.created_by, at: r.attention_at });
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  return { count: items.length, items };
}

export const badgeLabel = (n: number) => (n > 99 ? '99+' : String(n));

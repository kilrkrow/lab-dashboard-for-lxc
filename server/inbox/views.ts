/**
 * Read views shared by the owner routes, the agent REST routes and the agent tools.
 * They read only; permissions for reads are "any authenticated caller".
 */
import * as A from './actions.js';
import { computeBadge, listItems, type ListFilter, type View } from './query.js';
import type { Db } from './sqlite.js';

export interface ListParams {
  view?: unknown; assignee?: unknown; priority?: unknown; project?: unknown; ready?: unknown; needs_planning?: unknown;
}

const VIEWS: readonly View[] = ['wip', 'complete', 'all'];

/** Normalises loose list parameters (query string or tool arguments) into a filter. */
export function toFilter(p: ListParams): ListFilter {
  const view = (VIEWS.includes(p.view as View) ? p.view : 'wip') as View;
  const f: ListFilter = { view };
  if (typeof p.assignee === 'string' && p.assignee) f.assignee = p.assignee;
  const pr = p.priority;
  const list = Array.isArray(pr) ? pr : typeof pr === 'string' && pr ? pr.split(',') : typeof pr === 'number' ? [pr] : [];
  const nums = list.map((x) => (typeof x === 'string' && /^P[0-3]$/.test(x) ? Number(x[1]) : Number(x))).filter((n) => Number.isInteger(n) && n >= 0 && n <= 3);
  if (nums.length) f.priority = nums;
  if (p.project === 'none' || p.project === null) f.project = null; else if (typeof p.project === 'string' && p.project) f.project = p.project;
  if (p.ready === true || p.ready === '1') f.ready = true;
  if (p.needs_planning === true || p.needs_planning === '1') f.needsPlanning = true;
  return f;
}

export function listView(db: Db, now: number, f: ListFilter) {
  let macros = listItems(db, now, f);
  // "Ready for review" also matches a macro with a flagged micro.
  const microsOf = (id: string) => listItems(db, now, { parentId: id, view: 'all' });
  if (f.ready) {
    const withFlagged = listItems(db, now, { ...f, ready: undefined }).filter((m) => microsOf(m.id).some((c) => c.ready && c.state === 'wip'));
    const ids = new Set(macros.map((m) => m.id));
    macros = [...macros, ...withFlagged.filter((m) => !ids.has(m.id))];
  }
  const agents = (db.prepare('SELECT name FROM agents ORDER BY name').all() as Array<{ name: string }>).map((a) => a.name);
  const projects = (db.prepare("SELECT DISTINCT project FROM items WHERE project IS NOT NULL AND kind = 'macro' ORDER BY project").all() as Array<{ project: string }>).map((p) => p.project);
  const linkMap = new Map<string, Array<{ url: string; label: string }>>();
  for (const l of db.prepare('SELECT item_id, url, label FROM links ORDER BY id').all() as Array<{ item_id: string; url: string; label: string }>) {
    if (!linkMap.has(l.item_id)) linkMap.set(l.item_id, []);
    linkMap.get(l.item_id)!.push({ url: l.url, label: l.label });
  }
  return {
    now, view: f.view ?? 'wip',
    items: macros.map((m) => ({ ...m, links: linkMap.get(m.id) ?? [], micros: microsOf(m.id).map((c) => ({ ...c, links: linkMap.get(c.id) ?? [] })) })),
    badge: computeBadge(db, now),
    agents, projects,
  };
}

export function itemDetail(db: Db, now: number, rawId: unknown) {
  const item = A.requireExact(db, rawId);
  const micros = item.kind === 'macro' ? listItems(db, now, { parentId: item.id, view: 'all' }) : [];
  return {
    item,
    micros,
    notes: db.prepare('SELECT id, body, actor, at FROM notes WHERE item_id = ? ORDER BY id').all(item.id),
    links: db.prepare('SELECT id, url, label, actor, at FROM links WHERE item_id = ? ORDER BY id').all(item.id),
    history: db.prepare('SELECT action, from_value, to_value, actor, at FROM audit WHERE item_id = ? ORDER BY id DESC LIMIT 100').all(item.id),
  };
}

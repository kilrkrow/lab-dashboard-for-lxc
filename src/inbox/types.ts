// Shared shapes of the owner API (see docs/inbox/api.md). Kept in sync with server/inbox/http.ts.
export type View = 'wip' | 'complete' | 'all';

export interface Link { url: string; label: string }

export interface Item {
  id: string; kind: 'macro' | 'micro'; parent_id: string | null; seq: number;
  title: string; description: string; state: 'wip' | 'complete';
  ready: number; ready_by: string | null; ready_at: number | null;
  assignee: string | null; priority: number; due_at: number | null; project: string | null;
  created_by: string; created_at: number; updated_at: number;
  completed_at: number | null; completed_by: string | null;
  version: number;
  overdue?: boolean; needs_planning?: boolean; micro_count?: number;
  links?: Link[];
}
export interface Macro extends Item { micros: Item[] }

export interface BadgeEntry { id: string; reason: 'ready' | 'needs_planning'; by: string | null; at: number | null }
export interface Badge { count: number; items: BadgeEntry[] }

export interface ListResponse { now: number; view: View; items: Macro[]; badge: Badge; agents: string[]; projects: string[] }

export interface Detail {
  item: Item; micros: Item[];
  notes: Array<{ id: number; body: string; actor: string; at: number }>;
  links: Array<{ id: number; url: string; label: string; actor: string; at: number }>;
  history: Array<{ action: string; from_value: string | null; to_value: string | null; actor: string; at: number }>;
}

export interface AuthState {
  available: boolean; enrolled?: boolean; inbox: boolean; authenticated?: boolean;
  reenrol?: boolean; csrf?: string | null; lockedUntil?: number | null;
}

export interface Filters { assignee: string; priority: string; project: string; ready: boolean }
export const NO_FILTERS: Filters = { assignee: '', priority: '', project: '', ready: false };

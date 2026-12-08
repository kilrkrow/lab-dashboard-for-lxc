// Fictional fixtures for the inbox UI check (scripts/inbox-ui-check.mjs). Neutral names only.
// The fixed clock is Saturday 2026-12-05 09:00 in America/Los_Angeles (17:00 UTC).
import fs from 'node:fs';
import path from 'node:path';
import * as A from '../server/inbox/actions.ts';
import type { Actor } from '../server/inbox/policy.ts';
import { openStore } from '../server/inbox/store.ts';

export const T0 = Date.UTC(2026, 11, 5, 17, 0);
const H = 3_600_000, D = 24 * H;
const OWNER: Actor = { kind: 'owner', name: 'owner' };
const ag = (name: string, scope: 'planner' | 'write' = 'write'): Actor => ({ kind: 'agent', name, scope });

export type Variant = 'main' | 'many' | 'long' | 'badge99' | 'empty';

export function seed(dir: string, variant: Variant): void {
  const clock = { t: T0 - 7 * D };
  const store = openStore(dir, () => clock.t);
  const ctx = { db: store.db, now: () => clock.t };
  const v = (id: string) => A.getItem(store.db, id)!.version;
  const at = (ms: number) => { clock.t = ms; };
  for (const n of ['planner-a', 'agent-a', 'agent-b', 'agent-c', ...(variant === 'long' ? ['agent-with-a-very-long-name-for-tests-xx'] : [])]) A.registerAgent(ctx, OWNER, n);
  if (variant === 'empty') { store.db.close(); return; }

  if (variant === 'main' || variant === 'long' || variant === 'badge99') {
    // dove-tango-1: P0, overdue (Fri 23:00 PT), planner-a, project-x, four micros
    at(T0 - 5 * D);
    A.createMacro(ctx, OWNER, { title: 'Ship working prototype of Orbit Relay', priority: 0, due_at: '2026-12-04T23:00:00-08:00', project: 'project-x' }, 'dove-tango-1');
    A.assign(ctx, OWNER, 'dove-tango-1', 'planner-a', v('dove-tango-1'));
    const P = ag('planner-a', 'planner');
    at(T0 - 4 * D);
    A.createMicro(ctx, P, { parent: 'dove-tango-1', title: 'Message schema v1', priority: 0, assignee: 'agent-a' });
    A.createMicro(ctx, P, { parent: 'dove-tango-1', title: 'Retry queue with backoff', priority: 0, assignee: 'agent-a' });
    A.createMicro(ctx, P, { parent: 'dove-tango-1', title: 'Health endpoint + smoke test', priority: 1, assignee: 'agent-b' });
    A.createMicro(ctx, P, { parent: 'dove-tango-1', title: 'README quick start', priority: 3 });
    A.addLink(ctx, ag('agent-a'), 'dove-tango-1-alpha', 'https://example.com/orbit-relay/pull/12', 'PR #12');
    at(T0 - 3 * D);
    A.complete(ctx, OWNER, 'dove-tango-1-alpha', v('dove-tango-1-alpha'));
    A.addLink(ctx, ag('agent-a'), 'dove-tango-1-bravo', 'https://example.com/orbit-relay/pull/14', 'PR #14');
    at(T0 - 2 * H);
    A.flagReady(ctx, ag('agent-a'), 'dove-tango-1-bravo', v('dove-tango-1-bravo'));

    // lark-harbor-3: from agent-c, P1, due Tue 18:00, unassigned, no micros -> needs planning
    at(T0 - 3 * H);
    A.createMacro(ctx, ag('agent-c'), { title: variant === 'long'
      ? 'Calibrate greenhouse sensors across every bed, then write up the drift, the method, the spares we need, and a plan for the winter months so nothing freezes and no reading goes missing again'
      : 'Calibrate greenhouse sensors', priority: 2, due_at: '2026-12-08T18:00:00-08:00' }, 'lark-harbor-3');
    A.setPriority(ctx, OWNER, 'lark-harbor-3', 1, v('lark-harbor-3'));

    // fern-pilot-2: P2, agent-b, two micros done, macro flagged ready for review
    at(T0 - 6 * D);
    A.createMacro(ctx, OWNER, { title: 'Tidy backup report layout' }, 'fern-pilot-2');
    A.createMicro(ctx, OWNER, { parent: 'fern-pilot-2', title: 'Column widths' });
    A.createMicro(ctx, OWNER, { parent: 'fern-pilot-2', title: 'Dark theme contrast' });
    A.addLink(ctx, ag('agent-b'), 'fern-pilot-2-bravo', 'https://example.com/backup-report/pull/9', 'PR #9');
    A.assign(ctx, OWNER, 'fern-pilot-2', variant === 'long' ? 'agent-with-a-very-long-name-for-tests-xx' : 'agent-b', v('fern-pilot-2'));
    at(T0 - 2 * D);
    A.complete(ctx, OWNER, 'fern-pilot-2-alpha', v('fern-pilot-2-alpha'));
    A.complete(ctx, OWNER, 'fern-pilot-2-bravo', v('fern-pilot-2-bravo'));
    if (variant !== 'long') {
      at(T0 - 1 * H);
      A.flagReady(ctx, ag('agent-b'), 'fern-pilot-2', v('fern-pilot-2'));
    }

    // complete items
    at(T0 - 12 * D);
    A.createMacro(ctx, OWNER, { title: 'Migrate notes export' }, 'moss-quill-1');
    A.createMacro(ctx, OWNER, { title: 'Rotate demo tokens', priority: 1 }, 'reef-amber-4');
    at(Date.UTC(2026, 10, 30, 19));
    A.complete(ctx, OWNER, 'moss-quill-1', v('moss-quill-1'));
    at(Date.UTC(2026, 10, 28, 19));
    A.complete(ctx, OWNER, 'reef-amber-4', v('reef-amber-4'));
  }

  if (variant === 'badge99') {
    const ins = store.db.prepare("INSERT INTO items (id, kind, title, priority, created_by, created_at, updated_at, attention_at) VALUES (?, 'macro', ?, 3, 'agent-c', ?, ?, ?)");
    for (let i = 1; i <= 120; i++) ins.run(`flood-test-${i}`, `Flood item ${i}`, T0 - H, T0 - H, T0 - H);
  }

  if (variant === 'many') {
    const ins = store.db.prepare("INSERT INTO items (id, kind, parent_id, seq, title, priority, assignee, created_by, created_at, updated_at, seen_at, attention_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'owner', ?, ?, ?, ?)");
    for (let i = 1; i <= 240; i++) {
      const id = `many-macro-${i}`;
      ins.run(id, 'macro', null, 0, `Generated goal number ${i}`, i % 4, i % 3 ? 'agent-a' : null, T0 - i * H, T0 - i * H, T0, T0 - i * H);
      for (let k = 0; k < (i % 4); k++) ins.run(`${id}-${['alpha', 'bravo', 'charlie'][k]}`, 'micro', id, k, `Step ${k + 1} of goal ${i}`, k % 4, 'agent-b', T0 - i * H, T0 - i * H, T0, null);
    }
  }
  store.db.close();
}

if (process.argv[2]) {
  const [dir, variant] = process.argv.slice(2);
  fs.mkdirSync(path.resolve(dir), { recursive: true });
  seed(path.resolve(dir), (variant ?? 'main') as Variant);
}

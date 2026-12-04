// Child process for B5: races one operation over a list of macro ids on a shared WAL file.
import { claim, complete, createMicro, getItem } from '../actions.js';
import type { Actor } from '../policy.js';
import { openDb } from '../sqlite.js';

const [file, op, name, idsCsv] = process.argv.slice(2);
const db = openDb(file);
const ctx = { db, now: Date.now };
const owner: Actor = { kind: 'owner', name: 'owner' };
const agent: Actor = { kind: 'agent', name, scope: 'planner' };
const tally: Record<string, number> = {};
for (const id of idsCsv.split(',')) {
  let outcome = 'ok';
  try {
    if (op === 'claim') claim(ctx, agent, id, getItem(db, id)!.version);
    else if (op === 'micro') createMicro(ctx, agent, { parent: id, title: 'race' });
    else if (op === 'complete') {
      const it = getItem(db, id)!;
      const open = (db.prepare("SELECT count(*) AS c FROM items WHERE parent_id = ? AND state = 'wip'").get(id) as { c: number }).c;
      complete(ctx, owner, id, it.version, open ? { cascade: { openMicros: open } } : {});
    }
  } catch (e) { outcome = (e as { code?: string }).code ?? `error:${(e as Error).message}`; }
  tally[outcome] = (tally[outcome] ?? 0) + 1;
}
db.close();
process.stdout.write(JSON.stringify(tally));

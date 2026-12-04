import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createMacro, createMicro, editItem } from '../actions.js';
import { OWNER, PLANNER, WRITER, expectCode, fresh, tmpDir } from './helpers.js';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'b5-worker.ts');
const N = 200;

function run(file: string, op: string, name: string, ids: string[]): Promise<Record<string, number>> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', WORKER, file, op, name, ids.join(',')], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`worker exit ${code}`))));
  });
}

function seed(n: number) {
  const file = path.join(tmpDir(), 'inbox.db');
  const ctx = fresh(file);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(createMacro(ctx, OWNER, { title: `m${i}` }).id);
  return { ctx, file, ids };
}

test('B5 two processes claim: exactly one wins each item', async () => {
  const { ctx, file, ids } = seed(N);
  const [a, b] = await Promise.all([run(file, 'claim', PLANNER.name, ids), run(file, 'claim', WRITER.name, [...ids].reverse())]);
  assert.equal((a.ok ?? 0) + (b.ok ?? 0), N, JSON.stringify({ a, b }));
  for (const t of [a, b]) for (const k of Object.keys(t)) assert.ok(['ok', 'conflict', 'stale_version'].includes(k), k);
  const unassigned = ctx.db.prepare('SELECT count(*) AS c FROM items WHERE assignee IS NULL').get() as { c: number };
  assert.equal(unassigned.c, 0);
});

test('B5 two processes add micros: no duplicate micro word', async () => {
  const { ctx, file, ids } = seed(50);
  await Promise.all([run(file, 'micro', 'planbot', ids), run(file, 'micro', 'planbot', [...ids].reverse())]);
  const dup = ctx.db.prepare('SELECT parent_id, seq, count(*) c FROM items WHERE kind = ? GROUP BY parent_id, seq HAVING c > 1').all('micro');
  assert.equal(dup.length, 0);
  const count = ctx.db.prepare("SELECT count(*) AS c FROM items WHERE kind = 'micro'").get() as { c: number };
  assert.equal(count.c, 100);
});

for (const order of ['micro-first', 'complete-first']) {
  test(`B5 create_micro vs owner complete never leaves a complete macro with a wip micro (${order}, ${N})`, async () => {
    const { ctx, file, ids } = seed(N);
    const jobs = order === 'micro-first'
      ? [run(file, 'micro', 'planbot', ids), run(file, 'complete', 'owner', ids)]
      : [run(file, 'complete', 'owner', ids), run(file, 'micro', 'planbot', ids)];
    await Promise.all(jobs);
    const bad = ctx.db.prepare(`SELECT count(*) AS c FROM items m JOIN items c ON c.parent_id = m.id
      WHERE m.state = 'complete' AND c.state = 'wip'`).get() as { c: number };
    assert.equal(bad.c, 0);
  });
}

test('B5 stale version refused', () => {
  const ctx = fresh();
  const m = createMacro(ctx, OWNER, { title: 'm' }, 'dove-tango-1');
  editItem(ctx, OWNER, m.id, { title: 'n' }, m.version);
  expectCode(() => editItem(ctx, OWNER, m.id, { title: 'o' }, m.version), 'stale_version');
  createMicro(ctx, PLANNER, { parent: m.id, title: 'x' });
});

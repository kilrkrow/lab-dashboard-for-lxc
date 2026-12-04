import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Ctx } from '../actions.js';
import { registerAgent } from '../actions.js';
import type { Actor } from '../policy.js';
import { migrate } from '../schema.js';
import { openDb } from '../sqlite.js';

export const OWNER: Actor = { kind: 'owner', name: 'owner' };
export const PLANNER: Actor = { kind: 'agent', name: 'planbot', scope: 'planner' };
export const WRITER: Actor = { kind: 'agent', name: 'writebot', scope: 'write' };
export const WRITER2: Actor = { kind: 'agent', name: 'otherbot', scope: 'write' };
export const READER: Actor = { kind: 'agent', name: 'readbot', scope: 'read' };

export function tmpDir(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-test-')); }

export function fresh(file = ':memory:'): Ctx & { clock: { t: number } } {
  const db = openDb(file);
  migrate(db);
  const clock = { t: Date.UTC(2026, 11, 4, 12) };
  const ctx = { db, now: () => clock.t, clock };
  for (const a of [PLANNER, WRITER, WRITER2, READER]) registerAgent(ctx, OWNER, a.name);
  return ctx;
}

export function expectCode(fn: () => unknown, code: string): void {
  try { fn(); } catch (e) { if ((e as { code?: string }).code === code) return; throw e; }
  throw new Error(`expected InboxError ${code}`);
}

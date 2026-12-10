import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import * as A from '../actions.js';
import { CAPABILITIES, describe, invoke, visibleTo } from '../capabilities.js';
import { TRANSITIONS } from '../policy.js';
import { MIGRATIONS, migrate, schemaVersion } from '../schema.js';
import { backupRaw, contentHash, exportPlain, verifySnapshot } from '../snapshot.js';
import { openDb } from '../sqlite.js';
import { openStore } from '../store.js';
import { authenticate, bearerFrom, issueToken, listTokens, revokeAgentTokens, revokeToken, TOUCH_MS } from '../tokens.js';
import { OWNER, PLANNER, READER, WRITER, expectCode, fresh, tmpDir } from './helpers.js';
import { startHarness, type Client, type Harness } from './http-helpers.js';

// ─── tokens (data layer) ──────────────────────────────────────────────────────

test('S3 tokens: issue stores only a hash, registers new agents, list has no secrets', () => {
  const ctx = fresh();
  const r = issueToken(ctx.db, ctx.now(), OWNER, 'new-bot', 'write', 'laptop');
  assert.match(r.token, /^ibx_[0-9a-f]{12}_[0-9a-f]{64}$/);
  assert.equal(r.registered, true);
  assert.ok(ctx.db.prepare('SELECT 1 FROM agents WHERE name = ?').get('new-bot'));
  const secret = r.token.split('_')[2];
  const raw = JSON.stringify(ctx.db.prepare('SELECT * FROM agent_tokens').all());
  assert.ok(!raw.includes(secret), 'secret is not stored');
  assert.ok(!JSON.stringify(listTokens(ctx.db)).includes('hash'), 'list has no hash field');
  assert.equal(issueToken(ctx.db, ctx.now(), OWNER, 'new-bot', 'read').registered, false);
  expectCode(() => issueToken(ctx.db, ctx.now(), WRITER, 'x', 'read'), 'forbidden');
  expectCode(() => issueToken(ctx.db, ctx.now(), OWNER, 'Bad Name', 'read'), 'invalid_input');
  expectCode(() => issueToken(ctx.db, ctx.now(), OWNER, 'ok-name', 'admin'), 'invalid_input');
  const audits = ctx.db.prepare("SELECT action FROM audit WHERE action IN ('token_issue', 'register_agent') ORDER BY id").all() as Array<{ action: string }>;
  assert.deepEqual(audits.map((a) => a.action).filter((a) => a === 'token_issue').length, 2);
});

test('S3 tokens: authenticate maps to the agent; malformed, unknown, wrong-secret and revoked fail', () => {
  const ctx = fresh();
  const { token, row } = issueToken(ctx.db, ctx.now(), OWNER, WRITER.name, 'write');
  const a = authenticate(ctx.db, ctx.now(), token);
  assert.deepEqual(a && { kind: a.kind, name: a.name, scope: a.scope }, { kind: 'agent', name: WRITER.name, scope: 'write' });
  for (const bad of [undefined, '', 'ibx_', token + '0', token.slice(0, -1) + (token.endsWith('0') ? '1' : '0'), `ibx_${'a'.repeat(12)}_${'b'.repeat(64)}`, token.toUpperCase()]) {
    assert.equal(authenticate(ctx.db, ctx.now(), bad), null, String(bad));
  }
  revokeToken(ctx.db, ctx.now(), OWNER, row.id);
  assert.equal(authenticate(ctx.db, ctx.now(), token), null);
  expectCode(() => revokeToken(ctx.db, ctx.now(), OWNER, row.id), 'invalid_state');
  expectCode(() => revokeToken(ctx.db, ctx.now(), OWNER, 'ffffffffffff'), 'not_found');
});

test('S3 tokens: revocation is one-way, fields are immutable, rows are never deleted', () => {
  const ctx = fresh();
  const { row } = issueToken(ctx.db, ctx.now(), OWNER, READER.name, 'read');
  assert.throws(() => ctx.db.prepare('UPDATE agent_tokens SET scope = ? WHERE id = ?').run('planner', row.id), /immutable/);
  assert.throws(() => ctx.db.prepare('UPDATE agent_tokens SET hash = ? WHERE id = ?').run('0'.repeat(64), row.id), /immutable/);
  revokeToken(ctx.db, ctx.now(), OWNER, row.id);
  assert.throws(() => ctx.db.prepare('UPDATE agent_tokens SET revoked_at = NULL WHERE id = ?').run(row.id), /revoked once/);
  assert.throws(() => ctx.db.prepare('UPDATE agent_tokens SET revoked_at = 1, revoked_by = ? WHERE id = ?').run('x', row.id), /revoked once/);
  assert.throws(() => ctx.db.prepare('DELETE FROM agent_tokens').run(), /never deleted/);
});

test('S3 tokens: revoke by agent, last_used_at is throttled', () => {
  const ctx = fresh();
  const t1 = issueToken(ctx.db, ctx.now(), OWNER, WRITER.name, 'write');
  issueToken(ctx.db, ctx.now(), OWNER, WRITER.name, 'read');
  const other = issueToken(ctx.db, ctx.now(), OWNER, READER.name, 'read');
  authenticate(ctx.db, ctx.now(), t1.token);
  const first = listTokens(ctx.db).find((t) => t.id === t1.row.id)!.last_used_at;
  assert.equal(first, ctx.now());
  ctx.clock.t += TOUCH_MS - 1;
  authenticate(ctx.db, ctx.now(), t1.token);
  assert.equal(listTokens(ctx.db).find((t) => t.id === t1.row.id)!.last_used_at, first);
  ctx.clock.t += 1;
  authenticate(ctx.db, ctx.now(), t1.token);
  assert.equal(listTokens(ctx.db).find((t) => t.id === t1.row.id)!.last_used_at, ctx.now());
  assert.equal(revokeAgentTokens(ctx.db, ctx.now(), OWNER, WRITER.name).length, 2);
  assert.equal(revokeAgentTokens(ctx.db, ctx.now(), OWNER, WRITER.name).length, 0);
  assert.ok(authenticate(ctx.db, ctx.now(), other.token), 'other agents keep their tokens');
});

test('S3 bearerFrom: only a Bearer header counts', () => {
  assert.equal(bearerFrom(undefined), undefined);
  assert.equal(bearerFrom('Bearer abc'), 'abc');
  assert.equal(bearerFrom('bearer abc '), 'abc');
  assert.equal(bearerFrom('Basic abc'), '');
  assert.equal(bearerFrom('Bearer a b'), '');
});

test('S3 export strips token hashes', () => {
  const dir = tmpDir();
  const store = openStore(dir);
  issueToken(store.db, Date.now(), OWNER, 'bot', 'read');
  const r = exportPlain(store.db, path.join(dir, 'out'), Date.now());
  const j = JSON.parse(fs.readFileSync(r.json, 'utf8'));
  assert.equal(j.tables.agent_tokens.length, 1);
  assert.ok(!('hash' in j.tables.agent_tokens[0]));
  store.db.close();
});

test('S3 migration: an existing v1 database gets a snapshot before v2; a new one does not', () => {
  const dir = tmpDir();
  const db = openDb(path.join(dir, 'inbox.db'));
  migrate(db, {}, MIGRATIONS.slice(0, 1));
  assert.equal(schemaVersion(db), 1);
  const labels: string[] = [];
  migrate(db, { snapshot: (l) => labels.push(l) });
  assert.deepEqual(labels, ['pre-migration-v2']);
  assert.equal(schemaVersion(db), 2);
  db.close();
  const fresh2 = openDb(':memory:');
  const none: string[] = [];
  migrate(fresh2, { snapshot: (l) => none.push(l) });
  assert.deepEqual(none, []);
});

test('S3 migration: this build backs up and verifies a v1 database before migrating it (deploy step 2)', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'inbox.db');
  const db = openDb(file);
  migrate(db, {}, MIGRATIONS.slice(0, 1));
  A.createMacro({ db, now: () => 1 }, OWNER, { title: 'old data' }, 'dove-tango-1');
  const v1Hash = contentHash(db);
  db.close();
  const out = path.join(dir, 'bk', 'inbox-x.db');
  assert.equal(backupRaw(file, out), out);
  const v = verifySnapshot(out);
  assert.ok(v.ok);
  assert.equal(v.counts.items, 1);
  assert.ok(!('agent_tokens' in v.counts), 'a v1 backup has no token table to count');
  assert.equal(v.hash, v1Hash);
  const ro = openDb(file);
  assert.equal(schemaVersion(ro), 1, 'the backup did not migrate the live file');
  const r = exportPlain(ro, path.join(dir, 'exp'), 1);
  assert.equal(r.counts.items, 1);
  ro.close();
});

// ─── capabilities ─────────────────────────────────────────────────────────────

test('S3 capabilities: visibility follows policy.ts; owner-only steps are never exposed', () => {
  const names = (a: typeof READER) => visibleTo(a).map((c) => c.name).sort();
  assert.deepEqual(names(READER), ['inbox_get', 'inbox_list', 'inbox_search', 'inbox_whoami']);
  for (const a of [READER, WRITER, PLANNER]) {
    for (const c of visibleTo(a)) {
      if (c.action) assert.notEqual(TRANSITIONS[c.action][a.kind === 'agent' ? a.scope : 'owner'], 'no', `${a.name} ${c.name}`);
    }
  }
  assert.ok(!names(WRITER).includes('inbox_assign'));
  assert.ok(names(PLANNER).includes('inbox_assign'));
  const all = CAPABILITIES.map((c) => c.action).filter(Boolean);
  for (const ownerOnly of ['complete', 'reopen', 'seen', 'delete', 'reparent']) assert.ok(!all.includes(ownerOnly as never), ownerOnly);
  for (const c of describe(WRITER)) {
    assert.equal(c.inputSchema.additionalProperties, false, c.name);
    assert.ok(c.description.length > 20, c.name);
    assert.ok(!('run' in c));
  }
});

test('S3 capabilities: invoke checks scope, unknown tools, unknown and missing args, forged identity', () => {
  const ctx = fresh();
  expectCode(() => invoke(ctx, READER, 'inbox_create', { title: 'x' }), 'not_found');
  expectCode(() => invoke(ctx, WRITER, 'inbox_complete', {}), 'not_found');
  expectCode(() => invoke(ctx, WRITER, 'inbox_create', { title: 'x', state: 'complete' }), 'invalid_input');
  expectCode(() => invoke(ctx, WRITER, 'inbox_create', {}), 'invalid_input');
  expectCode(() => invoke(ctx, WRITER, 'inbox_create', []), 'invalid_input');
  expectCode(() => invoke(ctx, WRITER, 'inbox_create', { title: 'x', priority: 'P0' }), 'forbidden');
  const made = invoke(ctx, WRITER, 'inbox_create', { title: 'from a tool' }) as { item: A.Item };
  assert.equal(made.item.created_by, WRITER.name);
  assert.equal(made.item.priority, 2);
  const who = invoke(ctx, PLANNER, 'inbox_whoami', {}) as { agent: string; scope: string; tools: string[] };
  assert.equal(who.agent, PLANNER.name); assert.equal(who.scope, 'planner');
  // the full working loop for a write agent
  const it = invoke(ctx, OWNER, 'inbox_create', { title: 'owner task' }) as { item: A.Item };
  const claimed = invoke(ctx, WRITER, 'inbox_claim', { id: it.item.id, version: it.item.version }) as { item: A.Item };
  assert.equal(claimed.item.assignee, WRITER.name);
  invoke(ctx, WRITER, 'inbox_add_note', { id: it.item.id, body: 'done: did the thing' });
  const flagged = invoke(ctx, WRITER, 'inbox_flag_ready', { id: it.item.id, version: claimed.item.version }) as { item: A.Item };
  assert.equal(flagged.item.ready, 1);
  expectCode(() => invoke(ctx, WRITER, 'inbox_flag_ready', { id: it.item.id, version: claimed.item.version }), 'stale_version');
  assert.equal(A.getItem(ctx.db, it.item.id)!.state, 'wip', 'agents cannot complete');
});

// ─── HTTP: bearer REST and MCP ────────────────────────────────────────────────

let h: Harness; let owner: Client;
let tokens: Record<'read' | 'write' | 'planner', string>;
let db: ReturnType<typeof openStore>['db'];

before(async () => {
  h = await startHarness();
  ({ c: owner } = await h.enrol());
  db = openStore(h.dir, () => h.clock.t).db;
  tokens = {
    read: issueToken(db, h.clock.t, OWNER, 'agent-c', 'read').token,
    write: issueToken(db, h.clock.t, OWNER, 'agent-a', 'write').token,
    planner: issueToken(db, h.clock.t, OWNER, 'planner-a', 'planner').token,
  };
});
after(async () => { db.close(); await h.close(); });

async function call(method: string, p: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const hd: Record<string, string> = { ...headers };
  if (token !== null) hd.authorization = `Bearer ${token}`;
  if (body !== undefined) hd['content-type'] = 'application/json';
  const r = await fetch(h.base + p, { method, headers: hd, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  let json: unknown;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- asserted field by field
  return { status: r.status, headers: r.headers, body: json as any };
}

test('S3 REST: bearer auth, 401 with WWW-Authenticate, cookie ignored when a bearer header is sent', async () => {
  const ok = await call('GET', '/api/inbox/whoami', tokens.read);
  assert.equal(ok.status, 200); assert.equal(ok.body.agent, 'agent-c'); assert.equal(ok.body.scope, 'read');
  const bad = await call('GET', '/api/inbox/items', 'ibx_000000000000_' + '0'.repeat(64));
  assert.equal(bad.status, 401); assert.match(bad.headers.get('www-authenticate') ?? '', /^Bearer/);
  assert.equal((await call('GET', '/api/inbox/items', 'garbage')).status, 401);
  // a valid owner cookie does not rescue a bad bearer header
  const mixed = await call('GET', '/api/inbox/items', 'garbage', undefined, { cookie: owner.cookie });
  assert.equal(mixed.status, 401);
  // no bearer and no cookie: the owner login message
  assert.equal((await call('GET', '/api/inbox/items', null)).status, 401);
});

test('S3 REST: scopes are enforced; agents cannot complete; no CSRF needed; bad Origin refused', async () => {
  const created = await call('POST', '/api/inbox/items', tokens.write, { title: 'agent made this' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.item.created_by, 'agent-a');
  const id = created.body.item.id as string;
  assert.equal((await call('POST', '/api/inbox/items', tokens.read, { title: 'nope' })).status, 403);
  const claim = await call('POST', `/api/inbox/items/${id}/claim`, tokens.write, { version: created.body.item.version });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const done = await call('POST', `/api/inbox/items/${id}/complete`, tokens.write, { version: claim.body.item.version });
  assert.equal(done.status, 403);
  const seen = await call('POST', `/api/inbox/items/${id}/seen`, tokens.planner, {});
  assert.equal(seen.status, 403);
  const evil = await call('POST', `/api/inbox/items/${id}/notes`, tokens.write, { body: 'x' }, { origin: 'https://evil.example' });
  assert.equal(evil.status, 403);
  const note = await call('POST', `/api/inbox/items/${id}/notes`, tokens.write, { body: 'progress' });
  assert.equal(note.status, 201);
  const caps = await call('GET', '/api/inbox/capabilities', tokens.write);
  assert.ok(caps.body.capabilities.some((c: { name: string }) => c.name === 'inbox_claim'));
  assert.ok(!caps.body.capabilities.some((c: { name: string }) => c.name === 'inbox_assign'));
  const viaCap = await call('POST', '/api/inbox/capabilities/inbox_get', tokens.read, { id });
  assert.equal(viaCap.status, 200); assert.equal(viaCap.body.item.id, id);
  assert.equal((await call('POST', '/api/inbox/capabilities/inbox_assign', tokens.write, { id, version: 1, assignee: null })).status, 404);
});

const mcp = (token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  call('POST', '/api/mcp', token, body, { accept: 'application/json, text/event-stream', ...headers });

test('S3 MCP: initialize, notifications, tools/list per scope, ping', async () => {
  const init = await mcp(tokens.write, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, '2025-06-18');
  assert.ok(init.body.result.capabilities.tools);
  assert.match(init.body.result.instructions, /version/);
  const odd = await mcp(tokens.write, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.match(odd.body.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  const note = await mcp(tokens.write, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);
  const list = await mcp(tokens.read, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(list.body.result.tools.map((t: { name: string }) => t.name).sort(), ['inbox_get', 'inbox_list', 'inbox_search', 'inbox_whoami']);
  assert.equal(list.body.result.tools[0].annotations.readOnlyHint, true);
  assert.deepEqual((await mcp(tokens.read, { jsonrpc: '2.0', id: 'p', method: 'ping' })).body, { jsonrpc: '2.0', id: 'p', result: {} });
  assert.equal((await mcp(tokens.read, { jsonrpc: '2.0', id: 4, method: 'resources/list' })).body.error.code, -32601);
});

test('S3 MCP: tools/call results, tool errors, unknown tools, auth, transport errors', async () => {
  const created = await mcp(tokens.planner, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox_create', arguments: { title: 'planned', priority: 'P1' } } });
  assert.equal(created.body.result.isError, false, JSON.stringify(created.body));
  const item = created.body.result.structuredContent.item;
  assert.equal(item.created_by, 'planner-a'); assert.equal(item.priority, 1);
  assert.equal(JSON.parse(created.body.result.content[0].text).item.id, item.id);
  const stale = await mcp(tokens.planner, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inbox_set_priority', arguments: { id: item.id, version: 0, priority: 'P2' } } });
  assert.equal(stale.body.result.isError, true);
  assert.equal(stale.body.result.structuredContent.error.code, 'stale_version');
  assert.equal(stale.body.result.structuredContent.error.details.current, item.version);
  const near = await mcp(tokens.read, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inbox_get', arguments: { id: item.id.slice(0, -1) + '9' } } });
  assert.equal(near.body.result.structuredContent.error.code, 'bad_id');
  const hidden = await mcp(tokens.read, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'inbox_create', arguments: { title: 'x' } } });
  assert.equal(hidden.body.error.code, -32602);
  const batch = await mcp(tokens.read, [{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 'b', method: 'ping' }]);
  assert.deepEqual(batch.body.map((r: { id: string }) => r.id), ['a', 'b']);
  assert.equal((await mcp(null, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await mcp('ibx_x', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  // the owner cookie is not an MCP credential
  assert.equal((await mcp(null, { jsonrpc: '2.0', id: 1, method: 'ping' }, { cookie: owner.cookie })).status, 401);
  assert.equal((await mcp(tokens.read, { jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('GET', '/api/mcp', tokens.read)).status, 405);
  assert.equal((await call('DELETE', '/api/mcp', tokens.read)).status, 405);
  const parse = await mcp(tokens.read, '{not json');
  assert.equal(parse.status, 400); assert.equal(parse.body.error.code, -32700);
  const notObj = await mcp(tokens.read, 42);
  assert.equal(notObj.body.error.code, -32600);
});

test('S3 feature flag off: /api/mcp and agent routes are 404', async () => {
  const flag = path.join(h.dir, 'inbox-enabled');
  fs.rmSync(flag);
  try {
    assert.equal((await mcp(tokens.read, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
    assert.equal((await call('GET', '/api/inbox/whoami', tokens.read)).status, 404);
  } finally { fs.writeFileSync(flag, 'on'); }
});

/**
 * Owner command line on the container: `node server.mjs inbox <command>`.
 * Needs INBOX_DATA_DIR. Prints no secrets.
 */
import { assign, getItem, registerAgent } from './actions.js';
import { schemaVersion } from './schema.js';
import fs from 'node:fs';
import path from 'node:path';
import { AuthStore } from './auth/store.js';
import { backupRaw, exportPlain, prune, rowCounts, snapshot, verifySnapshot } from './snapshot.js';
import { openStore, validateDataDir } from './store.js';
import { issueToken, listTokens, revokeAgentTokens, revokeToken } from './tokens.js';

declare const __SERVER_VERSION__: string | undefined;
export const SERVER_VERSION = typeof __SERVER_VERSION__ === 'string' ? __SERVER_VERSION__ : 'dev';

const OWNER = { kind: 'owner' as const, name: process.env.INBOX_OWNER_LABEL || 'owner' };

const USAGE = `usage: inbox <command>
  version                    print the server version
  status                     schema version, row counts, server UTC time
  migrate                    apply pending migrations (snapshot first)
  snapshot [label]           consistent snapshot into INBOX_DATA_DIR/snapshots
  prune [keep]               keep the newest N snapshots (default 14)
  export <dir>               plain JSON + Markdown export and attachments manifest
  verify <snapshot-file>     integrity check, row counts and content hash
  backup-raw <file>          copy the DB as-is, no migration (deploy rollback); prints 'none' if no DB
  register-agent <name>      register an agent name (owner)
  assign <id> <agent|none>   assign or unassign an item (owner)
  token-issue <agent> <read|write|planner> [label]
                             issue an agent bearer token (registers the agent if new); shown once
  token-list                 every token: id, agent, scope, label, created, last used, revoked
  token-revoke <id>          revoke one token
  token-revoke --agent <a>   revoke every live token of agent <a>
  enable | disable           turn the inbox panel and /api/inbox on or off (default off)
  set-passcode               read a new owner passcode from stdin; revokes all sessions
  reset-totp                 drop the authenticator and recovery codes; revokes all sessions
  setup-code                 new one-time setup code for the first login (before enrolment)
  unlock                     clear login rate limits (all clients)
  revoke-sessions            log out every owner session
  auth-status                passcode set, enrolled, recovery codes left, live sessions`;

/** Reads one line from stdin without echoing it when stdin is a terminal. */
export async function readSecretLine(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY) {
    process.stderr.write(prompt);
    stdin.setRawMode(true);
  }
  return new Promise((resolve) => {
    let buf = '';
    const onData = (d: Buffer) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\n' || ch === '\r') { done(); return; }
        if (ch === '\u0003') { if (stdin.isTTY) stdin.setRawMode(false); process.exit(130); }
        if (ch === '\u007f') buf = buf.slice(0, -1); else buf += ch;
      }
    };
    const done = () => {
      stdin.off('data', onData); stdin.off('end', done);
      if (stdin.isTTY) { stdin.setRawMode(false); process.stderr.write('\n'); }
      stdin.pause();
      resolve(buf);
    };
    stdin.on('data', onData); stdin.on('end', done); stdin.resume();
  });
}

export async function runCli(argv: string[], out: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const [cmd, ...args] = argv;
  if (cmd === 'version' || cmd === '--version') { out(`inbox v${SERVER_VERSION}`); return 0; }
  if (!cmd || cmd === 'help' || cmd === '--help') { out(USAGE); return cmd ? 0 : 2; }
  if (cmd === 'verify') {
    if (!args[0]) { out(USAGE); return 2; }
    const v = verifySnapshot(args[0]);
    out(JSON.stringify(v, null, 2));
    return v.ok ? 0 : 1;
  }
  if (cmd === 'backup-raw') {
    if (!args[0] || !path.isAbsolute(args[0])) { out(USAGE); return 2; }
    try {
      const dir = validateDataDir(process.env.INBOX_DATA_DIR ?? '');
      out(backupRaw(path.join(dir, 'inbox.db'), args[0]) ?? 'none');
      return 0;
    } catch (err) { out(`error: ${(err as Error).message}`); return 1; }
  }
  const store = openStore(process.env.INBOX_DATA_DIR ?? '');
  const auth = new AuthStore(store.dataDir);
  const flag = path.join(store.dataDir, 'inbox-enabled');
  const ctx = { db: store.db, now: Date.now };
  try {
    switch (cmd) {
      case 'status':
        out(JSON.stringify({ version: SERVER_VERSION, utc: new Date().toISOString(), schema: schemaVersion(store.db), counts: rowCounts(store.db) }, null, 2));
        return 0;
      case 'migrate':
        out(`schema ${schemaVersion(store.db)}`);
        return 0;
      case 'snapshot':
        out(snapshot(store.db, store.snapshotDir, args[0] ?? 'manual', Date.now()));
        return 0;
      case 'prune': {
        const removed = prune(store.snapshotDir, args[0] ? Number(args[0]) : 14);
        out(`removed ${removed.length}`);
        return 0;
      }
      case 'export': {
        if (!args[0]) { out(USAGE); return 2; }
        const r = exportPlain(store.db, args[0], Date.now());
        out(JSON.stringify(r.counts));
        return 0;
      }
      case 'register-agent':
        if (!args[0]) { out(USAGE); return 2; }
        registerAgent(ctx, OWNER, args[0]);
        out(`registered ${args[0]}`);
        return 0;
      case 'assign': {
        if (args.length < 2) { out(USAGE); return 2; }
        const item = getItem(store.db, args[0]);
        const updated = assign(ctx, OWNER, args[0], args[1] === 'none' ? null : args[1], item?.version);
        out(`${updated.id} -> ${updated.assignee ?? 'unassigned'}`);
        return 0;
      }
      case 'token-issue': {
        if (args.length < 2) { out(USAGE); return 2; }
        const r = issueToken(store.db, Date.now(), OWNER, args[0], args[1], args.slice(2).join(' '));
        if (r.registered) out(`registered agent ${r.row.agent}`);
        out(`token ${r.row.id} for ${r.row.agent} (${r.row.scope}); shown once, store it now:`);
        out(r.token);
        return 0;
      }
      case 'token-list': {
        const iso = (t: number | null) => (t === null ? '-' : new Date(t).toISOString());
        const rows = listTokens(store.db);
        if (rows.length === 0) { out('no tokens'); return 0; }
        for (const t of rows) {
          out(`${t.id}  ${t.agent}  ${t.scope}  created ${iso(t.created_at)}  last used ${iso(t.last_used_at)}  ${t.revoked_at === null ? 'live' : `revoked ${iso(t.revoked_at)}`}${t.label ? `  "${t.label}"` : ''}`);
        }
        return 0;
      }
      case 'token-revoke': {
        if (args[0] === '--agent') {
          if (!args[1]) { out(USAGE); return 2; }
          const ids = revokeAgentTokens(store.db, Date.now(), OWNER, args[1]);
          out(ids.length ? `revoked ${ids.join(', ')}` : `no live tokens for ${args[1]}`);
          return 0;
        }
        if (!args[0]) { out(USAGE); return 2; }
        const t = revokeToken(store.db, Date.now(), OWNER, args[0]);
        out(`revoked ${t.id} (${t.agent})`);
        return 0;
      }
      case 'enable':
        fs.writeFileSync(flag, 'on\n', { mode: 0o600 });
        out('inbox enabled');
        return 0;
      case 'disable':
        fs.rmSync(flag, { force: true });
        out('inbox disabled');
        return 0;
      case 'set-passcode': {
        const a = await readSecretLine('new passcode: ');
        const b = process.stdin.isTTY ? await readSecretLine('again: ') : a;
        if (a !== b) { out('error: passcodes differ'); return 1; }
        const setup = auth.setPasscode(a);
        out('passcode set; all sessions revoked');
        if (setup) out(`one-time setup code for the first login (valid 24 h, shown once): ${setup}`);
        return 0;
      }
      case 'reset-totp':
        out('authenticator and recovery codes cleared; all sessions revoked; enrol again at next login');
        out(`one-time setup code for that login (valid 24 h, shown once): ${auth.resetTotp()}`);
        return 0;
      case 'setup-code': {
        if (auth.status().enrolled) { out('error: already enrolled; use reset-totp to enrol a new authenticator'); return 1; }
        out(`one-time setup code for the first login (valid 24 h, shown once): ${auth.resetTotp()}`);
        return 0;
      }
      case 'unlock':
        auth.unlock();
        out('login rate limits cleared');
        return 0;
      case 'revoke-sessions':
        out(`revoked ${auth.revokeSessions()} session(s)`);
        return 0;
      case 'auth-status':
        out(JSON.stringify({ inbox: fs.existsSync(flag) ? 'on' : 'off', ...auth.status() }, null, 2));
        return 0;
      default:
        out(USAGE);
        return 2;
    }
  } catch (err) {
    out(`error: ${(err as Error).message}`);
    return 1;
  } finally {
    store.db.close();
  }
}

# Inbox

## S3: agent access (v0.3.0)

Agents get their own bearer tokens (`inbox token-issue | token-list | token-revoke`), limited by
scope and the existing rule table. One capabilities list (`server/inbox/capabilities.ts`) drives
both the REST routes (`/api/inbox/capabilities`) and an MCP endpoint (`POST /api/mcp`), so
Claude Code, Claude Desktop and Cursor connect with a URL and a header. Schema v2 adds the
`agent_tokens` table (hashes only; the migration snapshots an existing database first).
Setup: [agents.md](agents.md). Design: [s3-agents.md](s3-agents.md). Routes: [api.md](api.md).

## S2: owner panel

S2 adds owner login (passcode + authenticator app, recovery codes), the session API, the inbox
panel and badge in the dashboard header, and the feature flag. See [api.md](api.md) for routes and
[npm.md](npm.md) for the proxy settings made by hand.

New owner commands: `enable | disable | set-passcode | setup-code | reset-totp | unlock | revoke-sessions | auth-status`.
`set-passcode` reads from stdin without echo and prints a one-time setup code (24 h) that the
first browser login needs, so nobody else who learns the passcode can enrol first. Saving the dashboard config now needs an owner login.
The broker refuses to start without `BROKER_BIND` (use `127.0.0.1`; any other address logs a
warning). Set `INBOX_ALLOWED_ORIGINS=https://<dashboard-host>` when a proxy rewrites `Host`.

Local UI check: `INBOX_UI_OUT=<dir> [INBOX_MOCKUP_DIR=<dir>] npm run ui:check`.

## S1: data core

The inbox is a small task store for the owner and their agents. S1 ships the data core only:
schema, rules, IDs, history, snapshots, export, an owner command line and the deploy script.
There is no HTTP API, no MCP endpoint and no UI yet; those arrive in later stages.

## Runtime

- Node 22.16 or newer: 22.13 unflagged `node:sqlite`, but 22.13 to 22.15 ship SQLite without FTS5.
  The server refuses older versions, and any build without FTS5, with a clear message.
- One bundled file, `dist-server/server.mjs` (`npm run broker:bundle`). No runtime npm dependencies.
- The SQLite experimental warning is filtered; every other warning still prints.
- `node:sqlite` is feature-detected (`Database` on newer Node, `DatabaseSync` on 22 and 24).
- The database is a WAL file at `$INBOX_DATA_DIR/inbox.db`, mode 600. `INBOX_DATA_DIR` must be
  absolute and outside the web root, `dist`, `dist-server` and any git checkout.

## Model

- **Macro** ids: `word-word-N` (two words from a 781-word list, a per-pair counter, N up to 999999).
- **Micro** ids: `<macro>-<word>`, words taken in order from a 100-word list that starts with the
  26 NATO words. At most 100 micros per macro; words are never reused.
- Every lookup by id is byte-exact. A near miss is refused with up to three suggestions and
  changes nothing. Fuzzy matching only exists in `search()`.
- Rows in `items` are never deleted. History tables (`revisions`, `notes`, `links`, priority,
  assignment, due, flag, `audit`) are append-only; triggers refuse UPDATE and DELETE.
- Every change takes the item's `version` and is refused if it is stale.
- Writes use `BEGIN IMMEDIATE` (one writer) with a 5 s busy timeout. Claims are compare-and-set.

## Who may do what

The rule table lives in `server/inbox/policy.ts` as data; tests compare it with an independent copy.
Complete, re-open and mark-seen are owner-only. Re-parenting and deleting are not allowed for anyone.
Read-scope agents cannot change anything. Write-scope agents may create P2/P3 macros, claim, flag
their own work ready, edit their own items, and add notes and links.

## Owner command line

```
INBOX_DATA_DIR=/var/lib/havenlab-inbox node server.mjs inbox <command>
  version | status | migrate | snapshot [label] | prune [keep] | export <dir>
  verify <snapshot-file> | register-agent <name> | assign <id> <agent|none>
```

Without `inbox` as the first argument, `server.mjs` starts the existing dashboard broker unchanged.
The broker gains one route, `GET /api/health`, which returns `{ ok, version }` and nothing else.

## Snapshots and export

- `snapshot` uses `VACUUM INTO` (consistent while live). A snapshot is taken automatically before
  every schema migration after the first, and by the deploy script before every swap.
- `prune` keeps the newest 14 snapshots. `verify` runs `integrity_check` and prints row counts and a
  content hash so a staged restore can be compared with the live database.
- `export` writes JSON, Markdown and an (empty for now) attachments manifest.

## Deploy

`scripts/lxc/deploy-broker.sh <server.mjs>` on the container (POSIX sh), or
`scripts/lxc/deploy-broker.ps1` from Windows (copies the bundle and the script, then runs it).

1. Stamps the artifact into `releases/<UTC stamp>/server.mjs`.
2. Copies the inbox DB as it is (`inbox backup-raw`, no migration) into
   `$INBOX_DATA_DIR/deploy-backups/inbox-<stamp>.db` with the new artifact's CLI; aborts before
   any swap if that fails. Keeps 5 backups.
3. Swaps `server.mjs` as a symlink (the systemd unit is unchanged). A plain `server.mjs` found on
   the first run is kept as `releases/pre-symlink`.
4. Restarts the service explicitly and health-checks `/api/health` with retries.
5. If the restart, the nginx reload or the health check fails: stops the service, puts the DB
   back from that backup (the new DB is kept in `deploy-backups/rolled-back-<stamp>/`), restores
   the previous program and nginx file, and restarts. On a first-ever deploy there is nothing to
   roll back to, so the service is left stopped. Keeps 5 stamped releases.

Inbox writes made between the backup and a rollback (a few seconds) are not in the restored DB;
they stay in the kept copy under `deploy-backups/rolled-back-<stamp>/`. A rollback to a release
older than `/api/health` counts any HTTP answer from the port as running.

Manual rollback to an earlier release: stop the service, copy the matching
`deploy-backups/inbox-<stamp>.db` to `inbox.db` (remove `inbox.db-wal` and `inbox.db-shm`),
point `server.mjs` at `releases/<previous stamp>/server.mjs`, start the service.

## Tests

`npm run test:server` runs B1-B8 (no-delete, rule table, ids, exact match, two-process
concurrency, history and ordering, snapshot and restore, deploy and rollback with a fake
systemctl). `npm run lint:words` checks the word lists. `npm run scan:h1` scans added lines.

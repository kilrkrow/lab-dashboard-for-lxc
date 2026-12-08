#!/bin/sh
# B8: deploy + rollback rehearsal with a fake systemctl and temp dirs. No real services touched.
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d)
trap '[ -f "$T/pid" ] && kill "$(cat "$T/pid")" 2>/dev/null; rm -rf "$T"' EXIT
fail() { printf 'B8 FAIL: %s\n' "$*" >&2; exit 1; }

# Always rebuild so the rehearsal never runs a stale bundle (B8_REUSE_BUNDLE=1 skips it).
[ "${B8_REUSE_BUNDLE:-}" = 1 ] && [ -f "$ROOT/dist-server/server.mjs" ] || (cd "$ROOT" && node scripts/bundle-server.mjs >/dev/null)
PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
APP="$T/app"; DATA="$T/data"; mkdir -p "$APP" "$DATA"
printf 'PORT=%s\nBROKER_BIND=127.0.0.1\nINBOX_DATA_DIR=%s\n' "$PORT" "$DATA" > "$APP/.env"

# Fake systemctl: logs every call; restart (re)starts node on APP/server.mjs; stop kills it.
# If T/fail-restart exists, the next restart stops the service, fails to start it, exits 1 once.
cat > "$T/systemctl" <<FAKE
#!/bin/sh
echo "\$*" >> "$T/calls"
if [ "\$1" = stop ] || [ "\$1" = restart ]; then
  [ -f "$T/pid" ] && kill "\$(cat "$T/pid")" 2>/dev/null && sleep 0.3
  rm -f "$T/pid"
fi
if [ "\$1" = restart ] && [ -f "$T/fail-restart" ]; then rm -f "$T/fail-restart"; exit 1; fi
if [ "\$1" = restart ]; then
  [ -f "$T/pid" ] && kill "\$(cat "$T/pid")" 2>/dev/null && sleep 0.3
  BROKER_BIND=127.0.0.1 PORT=$PORT nohup node "\${APP_DIR:-$APP}/server.mjs" >"$T/svc.log" 2>&1 &
  echo \$! > "$T/pid"
fi
exit 0
FAKE
chmod +x "$T/systemctl"
export APP_DIR="$APP" SYSTEMCTL="$T/systemctl" HEALTH_TRIES=8

# Initial state: a plain server.mjs (as on the container today) and a DB with rows.
cp "$ROOT/dist-server/server.mjs" "$APP/server.mjs"
INBOX_DATA_DIR="$DATA" node "$APP/server.mjs" inbox register-agent planbot >/dev/null
rows() { INBOX_DATA_DIR="$DATA" node "$APP/server.mjs" inbox status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).counts.agents))'; }
"$T/systemctl" restart havenlab-broker; : > "$T/calls"

# 1. Good deploy.
sh "$ROOT/scripts/lxc/deploy-broker.sh" "$ROOT/dist-server/server.mjs" > "$T/out1" 2>&1 || { cat "$T/out1"; fail "good deploy failed"; }
[ -L "$APP/server.mjs" ] || fail "server.mjs is not a symlink after deploy"
ls "$APP/releases" | grep -qE '^[0-9]{8}T[0-9]{6}Z$' || fail "no stamped release"
[ -f "$APP/releases/pre-symlink/server.mjs" ] || fail "previous plain file not kept"
ls "$DATA/deploy-backups" | grep -qE '^inbox-[0-9]{8}T[0-9]{6}Z\.db$' || fail "no pre-deploy DB backup"
grep -q '^restart havenlab-broker$' "$T/calls" || fail "restart was not explicit"
GOOD=$(readlink "$APP/server.mjs")
BEFORE=$(rows)

# 2. Broken bundle: CLI works (snapshot passes) but the server exits at start.
sleep 1
{ printf 'if (process.argv[2] !== "inbox") { console.error("broken"); process.exit(1); }\n'; cat "$ROOT/dist-server/server.mjs"; } > "$T/broken.mjs"
if sh "$ROOT/scripts/lxc/deploy-broker.sh" "$T/broken.mjs" > "$T/out2" 2>&1; then cat "$T/out2"; fail "broken deploy reported success"; fi
grep -q 'rolled back to the previous release (healthy)' "$T/out2" || { cat "$T/out2"; fail "no healthy rollback"; }
[ "$(readlink "$APP/server.mjs")" = "$GOOD" ] || fail "symlink not restored"
[ "$(rows)" = "$BEFORE" ] || fail "DB row count changed"

# 3. Snapshot failure aborts before any swap.
sleep 1
printf 'process.exit(3)\n' > "$T/nocli.mjs"
if sh "$ROOT/scripts/lxc/deploy-broker.sh" "$T/nocli.mjs" > "$T/out3" 2>&1; then fail "deploy without snapshot succeeded"; fi
grep -q 'nothing swapped' "$T/out3" || fail "snapshot failure message missing"
[ "$(readlink "$APP/server.mjs")" = "$GOOD" ] || fail "swapped despite snapshot failure"

# 4. systemctl restart itself fails (exit 1) after the swap: must roll back, not exit with the new release live.
sleep 1
touch "$T/fail-restart"
if sh "$ROOT/scripts/lxc/deploy-broker.sh" "$ROOT/dist-server/server.mjs" > "$T/out4" 2>&1; then cat "$T/out4"; fail "deploy with failing restart reported success"; fi
grep -q 'restart failed; rolling back' "$T/out4" || { cat "$T/out4"; fail "restart failure did not trigger rollback"; }
grep -q 'rolled back to the previous release (healthy)' "$T/out4" || { cat "$T/out4"; fail "no healthy rollback after restart failure"; }
[ "$(readlink "$APP/server.mjs")" = "$GOOD" ] || fail "symlink not restored after restart failure"

# 5. A release that changes the schema and then fails: rollback must restore the DB as it was.
sleep 1
hastable() { node -e 'const m=require("node:sqlite");const d=new (m.DatabaseSync)(process.argv[1],{readOnly:true});console.log(d.prepare("SELECT count(*) c FROM sqlite_master WHERE name=?").get("zz_v2").c);d.close()' "$1" 2>/dev/null; }
{ printf 'if (process.argv[2] !== "inbox") { const { DatabaseSync } = await import("node:sqlite"); const d = new DatabaseSync("%s/inbox.db"); d.exec("CREATE TABLE zz_v2 (x)"); d.close(); process.exit(1); }\n' "$DATA"; cat "$ROOT/dist-server/server.mjs"; } > "$T/migrating.mjs"
if sh "$ROOT/scripts/lxc/deploy-broker.sh" "$T/migrating.mjs" > "$T/out5" 2>&1; then cat "$T/out5"; fail "migrating broken deploy reported success"; fi
grep -q 'DB restored from deploy-backups' "$T/out5" || { cat "$T/out5"; fail "DB was not restored on rollback"; }
grep -q 'rolled back to the previous release (healthy)' "$T/out5" || { cat "$T/out5"; fail "no healthy rollback after schema change"; }
[ "$(hastable "$DATA/inbox.db")" = 0 ] || fail "rolled-back DB still has the new schema"
ls "$DATA"/deploy-backups/rolled-back-*/inbox.db >/dev/null 2>&1 || fail "migrated DB copy not kept"
[ "$(rows)" = "$BEFORE" ] || fail "DB row count changed after DB restore"
[ "$(readlink "$APP/server.mjs")" = "$GOOD" ] || fail "symlink not restored after schema change"

# 5b. Rolling back to a release that predates /api/health (answers 404 there) still counts as running.
sleep 1
printf 'import http from "node:http";\nhttp.createServer((q, s) => { s.writeHead(404); s.end(); }).listen(Number(process.env.PORT), "127.0.0.1");\n' > "$T/legacy.mjs"
mkdir -p "$APP/releases/legacy"; cp "$T/legacy.mjs" "$APP/releases/legacy/server.mjs"
ln -sfn "$APP/releases/legacy/server.mjs" "$APP/server.mjs"; "$T/systemctl" restart havenlab-broker
if sh "$ROOT/scripts/lxc/deploy-broker.sh" "$T/broken.mjs" > "$T/out5b" 2>&1; then fail "broken deploy over legacy reported success"; fi
grep -q 'rolled back to the previous release (healthy)' "$T/out5b" || { cat "$T/out5b"; fail "rollback to a release without /api/health not recognised"; }
[ "$(readlink "$APP/server.mjs")" = "$APP/releases/legacy/server.mjs" ] || fail "symlink not restored to legacy"
ln -sfn "$GOOD" "$APP/server.mjs"; "$T/systemctl" restart havenlab-broker

# 6. First-ever deploy (no previous server.mjs) that fails: no rollback target, service left stopped.
APP2="$T/app2"; mkdir -p "$APP2"; printf 'PORT=%s\nBROKER_BIND=127.0.0.1\n' "$PORT" > "$APP2/.env"
"$T/systemctl" stop havenlab-broker
if APP_DIR="$APP2" HEALTH_TRIES=2 sh "$ROOT/scripts/lxc/deploy-broker.sh" "$T/broken.mjs" > "$T/out6" 2>&1; then fail "first broken deploy reported success"; fi
grep -q 'first deploy: no previous release' "$T/out6" || { cat "$T/out6"; fail "first-deploy failure message missing"; }

# 7. Missing BROKER_BIND aborts before anything changes.
sleep 1
sed -i '/^BROKER_BIND=/d' "$APP/.env"
if sh "$ROOT/scripts/lxc/deploy-broker.sh" "$ROOT/dist-server/server.mjs" > "$T/out7" 2>&1; then fail "deploy without BROKER_BIND succeeded"; fi
grep -q 'BROKER_BIND is not set' "$T/out7" || { cat "$T/out7"; fail "missing-bind message"; }
[ "$(readlink "$APP/server.mjs")" = "$GOOD" ] || fail "swapped despite missing bind"

echo "B8 ok: deploy, backup, explicit restart, broken-bundle rollback, backup-abort, failing-restart rollback, DB restore, legacy rollback, first-deploy, bind preflight"

#!/bin/sh
# B8: deploy + rollback rehearsal with a fake systemctl and temp dirs. No real services touched.
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d)
trap '[ -f "$T/pid" ] && kill "$(cat "$T/pid")" 2>/dev/null; rm -rf "$T"' EXIT
fail() { printf 'B8 FAIL: %s\n' "$*" >&2; exit 1; }

[ -f "$ROOT/dist-server/server.mjs" ] || (cd "$ROOT" && node scripts/bundle-server.mjs >/dev/null)
PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
APP="$T/app"; DATA="$T/data"; mkdir -p "$APP" "$DATA"
printf 'PORT=%s\nINBOX_DATA_DIR=%s\n' "$PORT" "$DATA" > "$APP/.env"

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
  PORT=$PORT nohup node "$APP/server.mjs" >"$T/svc.log" 2>&1 &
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
ls "$DATA/snapshots" | grep -q 'pre-deploy' || fail "no pre-deploy DB snapshot"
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

echo "B8 ok: deploy, snapshot, explicit restart, broken-bundle rollback, snapshot-abort, failing-restart rollback"

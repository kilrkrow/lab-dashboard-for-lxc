#!/bin/sh
# Deploys a bundled server.mjs on the container. POSIX sh; run as the service owner (or root).
#
#   deploy-broker.sh <path-to-new-server.mjs> [nginx-site-file]
#
# Steps: stamp the artifact into releases/<stamp>/, check any nginx site file, copy the inbox
# DB as-is (no migration) into INBOX_DATA_DIR/deploy-backups/ with the NEW artifact's CLI
# (abort before any swap if that fails), swap the server.mjs symlink, restart explicitly,
# health-check with retries. On any failure after the swap it stops the service, restores the
# DB from that backup (the migrated copy is kept in deploy-backups/rolled-back-<stamp>/),
# restores the previous program and nginx file, and restarts.
# The systemd unit is unchanged: it keeps running <APP_DIR>/server.mjs.
#
# Environment (all optional):
#   APP_DIR         default /opt/havenlab-broker
#   SERVICE         default havenlab-broker
#   SYSTEMCTL       default systemctl (tests point this at a fake)
#   NODE            default node
#   HEALTH_URL      default http://127.0.0.1:${PORT:-8787}/api/health
#   HEALTH_TRIES    default 15 (one second apart)
#   KEEP_RELEASES   default 5
#   NGINX_SITE      target path for an optional nginx site file
#   NGINX           default nginx
#   INBOX_DATA_DIR  read from APP_DIR/.env when unset
set -eu

ARTIFACT=${1:?usage: deploy-broker.sh <server.mjs> [nginx-site-file]}
NGINX_SRC=${2:-}
APP_DIR=${APP_DIR:-/opt/havenlab-broker}
SERVICE=${SERVICE:-havenlab-broker}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
NODE=${NODE:-node}
HEALTH_TRIES=${HEALTH_TRIES:-15}
KEEP_RELEASES=${KEEP_RELEASES:-5}
NGINX=${NGINX:-nginx}

log() { printf '[deploy] %s\n' "$*"; }
die() { printf '[deploy] FAIL: %s\n' "$*" >&2; exit 1; }

[ -f "$ARTIFACT" ] || die "artifact not found: $ARTIFACT"
[ -d "$APP_DIR" ] || die "APP_DIR not found: $APP_DIR"

if [ -z "${INBOX_DATA_DIR:-}" ] && [ -f "$APP_DIR/.env" ]; then
  INBOX_DATA_DIR=$(sed -n 's/^INBOX_DATA_DIR=//p' "$APP_DIR/.env" | tail -n 1 | tr -d '"'"'"'')
fi
if [ -z "${PORT:-}" ] && [ -f "$APP_DIR/.env" ]; then
  PORT=$(sed -n 's/^PORT=//p' "$APP_DIR/.env" | tail -n 1 | tr -d '"'"'"'')
fi
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:${PORT:-8787}/api/health}

# From v0.2.0 the broker refuses to start without an explicit loopback bind.
if [ -z "${BROKER_BIND:-}" ] && [ -f "$APP_DIR/.env" ]; then
  BROKER_BIND=$(sed -n 's/^BROKER_BIND=//p' "$APP_DIR/.env" | tail -n 1 | tr -d '"'"'"'')
fi
case "${BROKER_BIND:-}" in
  '') die "BROKER_BIND is not set in $APP_DIR/.env (add BROKER_BIND=127.0.0.1); nothing changed" ;;
  0.0.0.0|::|'[::]'|'*') die "BROKER_BIND=$BROKER_BIND binds all interfaces; refusing; nothing changed" ;;
esac

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
REL="$APP_DIR/releases/$STAMP"
[ -e "$REL" ] && die "release exists: $REL"
mkdir -p "$REL"
cp "$ARTIFACT" "$REL/server.mjs"
log "staged releases/$STAMP"

# Previous target: symlink target, or a plain file migrated into releases/ once.
PREV=""
if [ -L "$APP_DIR/server.mjs" ]; then
  PREV=$(readlink "$APP_DIR/server.mjs")
elif [ -f "$APP_DIR/server.mjs" ]; then
  mkdir -p "$APP_DIR/releases/pre-symlink"
  cp -p "$APP_DIR/server.mjs" "$APP_DIR/releases/pre-symlink/server.mjs"
  PREV="$APP_DIR/releases/pre-symlink/server.mjs"
  log "kept the current plain server.mjs as releases/pre-symlink"
fi

NGINX_BACKUP=""
restore_nginx_file() {
  [ -n "$NGINX_SRC" ] || return 0
  if [ -n "$NGINX_BACKUP" ]; then cp -p "$NGINX_BACKUP" "$NGINX_SITE"; else rm -f "$NGINX_SITE"; fi
}
if [ -n "$NGINX_SRC" ]; then
  [ -n "${NGINX_SITE:-}" ] || die "NGINX_SITE must be set to install an nginx site file"
  if [ -f "$NGINX_SITE" ]; then NGINX_BACKUP="$REL/nginx-site.prev"; cp -p "$NGINX_SITE" "$NGINX_BACKUP"; fi
  cp "$NGINX_SRC" "$REL/nginx-site"
  cp "$NGINX_SRC" "$NGINX_SITE"
  if ! "$NGINX" -t >/dev/null 2>&1; then
    restore_nginx_file
    die "nginx -t failed; site file restored, nothing swapped"
  fi
fi

# DB backup through the new artifact's CLI, taken BEFORE anything can migrate the database.
DB_FILE=""; DB_BACKUP=""; BK_DIR=""
if [ -n "${INBOX_DATA_DIR:-}" ]; then
  DB_FILE="$INBOX_DATA_DIR/inbox.db"
  BK_DIR="$INBOX_DATA_DIR/deploy-backups"
  if ! INBOX_DATA_DIR="$INBOX_DATA_DIR" "$NODE" "$REL/server.mjs" inbox backup-raw "$BK_DIR/inbox-$STAMP.db" > "$REL/db-backup.out" 2>&1; then
    restore_nginx_file
    die "DB backup failed; nothing swapped"
  fi
  BK_OUT=$(tail -n 1 "$REL/db-backup.out")
  if [ -f "$BK_DIR/inbox-$STAMP.db" ]; then DB_BACKUP="$BK_DIR/inbox-$STAMP.db"; log "DB backup taken: deploy-backups/inbox-$STAMP.db"
  elif [ "$BK_OUT" = none ]; then log "no inbox DB yet; nothing to back up"
  else restore_nginx_file; die "DB backup produced no file; nothing swapped"; fi
else
  log "INBOX_DATA_DIR unset; no inbox DB to back up"
fi

# Puts the database back exactly as the previous release left it. Service must be stopped.
restore_db() {
  [ -n "$DB_FILE" ] || return 0
  aside="$BK_DIR/rolled-back-$STAMP"
  mkdir -p "$aside" && chmod 700 "$aside"
  for f in "$DB_FILE" "$DB_FILE-wal" "$DB_FILE-shm"; do [ -e "$f" ] && mv -f "$f" "$aside/"; done
  if [ -n "$DB_BACKUP" ]; then
    cp "$DB_BACKUP" "$DB_FILE" && chmod 600 "$DB_FILE"
    log "DB restored from deploy-backups/inbox-$STAMP.db (new copy kept in deploy-backups/rolled-back-$STAMP)"
  else
    log "no DB before this deploy; the new one was moved to deploy-backups/rolled-back-$STAMP"
  fi
}

swap() { ln -sfn "$1" "$APP_DIR/server.mjs.next" && mv -f "$APP_DIR/server.mjs.next" "$APP_DIR/server.mjs"; }

health() {
  i=0
  while [ "$i" -lt "$HEALTH_TRIES" ]; do
    if "$NODE" -e '
      fetch(process.argv[1]).then(async (r) => { const j = await r.json(); process.exit(r.ok && j.ok ? 0 : 1); })
        .catch(() => process.exit(1));' "$HEALTH_URL" 2>/dev/null; then
      return 0
    fi
    i=$((i + 1)); sleep 1
  done
  return 1
}

# Rollback check: the previous release may predate /api/health (pre-symlink), so any HTTP answer
# from the port counts as "running" there.
health_any() {
  i=0
  while [ "$i" -lt "$HEALTH_TRIES" ]; do
    if "$NODE" -e 'fetch(process.argv[1]).then((r) => process.exit(r.status < 500 ? 0 : 1)).catch(() => process.exit(1));' "$HEALTH_URL" 2>/dev/null; then
      return 0
    fi
    i=$((i + 1)); sleep 1
  done
  return 1
}

# Every failure after the swap (restart, nginx reload, health) goes through rollback(), so a
# non-zero exit under set -eu can never leave the new release live.
rollback() {
  log "$1; rolling back"
  "$SYSTEMCTL" stop "$SERVICE" || true
  restore_db || log "DB restore FAILED: restore deploy-backups/inbox-$STAMP.db by hand"
  restore_nginx_file
  [ -n "$NGINX_SRC" ] && { "$SYSTEMCTL" reload nginx || true; }
  if [ -z "$PREV" ]; then
    die "first deploy: no previous release to roll back to; service left stopped"
  fi
  swap "$PREV"
  if "$SYSTEMCTL" restart "$SERVICE" && health_any; then die "rolled back to the previous release (healthy)"; fi
  die "rolled back, but the previous release is not healthy either"
}

swap "$REL/server.mjs"
log "swapped server.mjs -> releases/$STAMP"
"$SYSTEMCTL" restart "$SERVICE" || rollback "restart failed"
if [ -n "$NGINX_SRC" ]; then "$SYSTEMCTL" reload nginx || rollback "nginx reload failed"; fi
health || rollback "health check failed"
log "healthy"

# Keep the newest KEEP_RELEASES stamped releases (pre-symlink is never pruned).
ls -1 "$APP_DIR/releases" | grep -E '^[0-9]{8}T[0-9]{6}Z$' | sort -r | tail -n +"$((KEEP_RELEASES + 1))" | while read -r old; do
  [ "$APP_DIR/releases/$old" = "$REL" ] || rm -rf "$APP_DIR/releases/$old"
done
if [ -n "$BK_DIR" ] && [ -d "$BK_DIR" ]; then
  ls -1 "$BK_DIR" | grep -E '^inbox-[0-9]{8}T[0-9]{6}Z\.db$' | sort -r | tail -n +"$((KEEP_RELEASES + 1))" | while read -r old; do
    rm -f "$BK_DIR/$old"
  done
fi
log "done: releases/$STAMP"

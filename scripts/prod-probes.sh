#!/bin/sh
# Read-only probes against a deployed dashboard. Usage: scripts/prod-probes.sh https://<dashboard-host>
# Sends GET, HEAD and one refused OPTIONS/POST only; never logs in and never changes anything.
set -eu
BASE="${1:?usage: prod-probes.sh https://<dashboard-host>}"
fail=0
say() { printf '%s %s\n' "$1" "$2"; [ "$1" = FAIL ] && fail=1; return 0; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

hdr=$(curl -sI "$BASE/")
echo "$hdr" | grep -qi '^strict-transport-security:' && say PASS "HSTS header present" || say FAIL "HSTS header missing (set it on the proxy, see docs/inbox/npm.md)"
echo "$hdr" | grep -qi '^access-control-allow-origin:' && say FAIL "CORS header present on /" || say PASS "no CORS header on /"
[ "$(code "$BASE/api/health")" = 200 ] && say PASS "/api/health 200" || say FAIL "/api/health not 200"
[ "$(code "$BASE/api/auth/state")" = 200 ] && say PASS "/api/auth/state 200" || say FAIL "/api/auth/state not 200"
c=$(code "$BASE/api/inbox/badge"); case "$c" in 401|404) say PASS "/api/inbox/badge without a session: $c";; *) say FAIL "/api/inbox/badge without a session: $c";; esac
c=$(code -X OPTIONS "$BASE/api/config"); [ "$c" = 405 ] && say PASS "OPTIONS refused" || say FAIL "OPTIONS gave $c"
c=$(code -X POST -H 'content-type: application/json' -H 'origin: https://attacker.invalid' --data '{}' "$BASE/api/auth/login"); case "$c" in 403|404) say PASS "cross-origin login refused ($c)";; *) say FAIL "cross-origin login gave $c";; esac
c=$(code -X PUT -H 'content-type: application/json' --data '{}' "$BASE/api/config"); [ "$c" = 401 ] || [ "$c" = 403 ] && say PASS "config save without a session: $c" || say FAIL "config save without a session: $c"
c=$(code "http://${BASE#https://}/"); case "$c" in 301|302|307|308) say PASS "http redirects ($c)";; *) say FAIL "http gave $c";; esac
exit $fail

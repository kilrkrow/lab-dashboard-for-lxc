# Inbox HTTP API (S2, owner panel)

All routes are same-origin JSON. There are no CORS headers anywhere; `OPTIONS` returns 405.
Request bodies are capped at 64 KB. Errors are `{ "error": { "code", "message", "details"? } }`.

## Auth (`/api/auth/*`, available even when the inbox flag is off)

| Method | Path | Needs | Notes |
|---|---|---|---|
| GET | `/api/auth/state` | - | `{ configured, loggedIn, reenrol, csrf?, inbox }` |
| POST | `/api/auth/login` | Origin | `{ passcode, code }` or `{ passcode, recovery }`. First login is `{ passcode, setup }` (the one-time code printed by `inbox set-passcode`) and returns `{ enrol }` (QR data) instead of a session |
| POST | `/api/auth/enrol/confirm` | Origin | `{ id, code }`. Returns 8 recovery codes once and revokes other sessions |
| POST | `/api/auth/enrol/start` | session, CSRF | Re-enrol the authenticator |
| POST | `/api/auth/logout` | session, CSRF | This browser |
| POST | `/api/auth/logout-all` | session, CSRF | Every session |

Session cookie `inbox_sid`: HttpOnly, Secure, SameSite=Strict, Path=/. Idle timeout 12 h (sliding),
absolute 7 days. Five wrong attempts from one client lock that client for 15 minutes (429 with
`until`); other clients are not affected. After 50 wrong attempts from all clients within 15
minutes, every attempt from an address without a successful login in the last 30 days must
wait 3 s after the last failure (global slow mode); the owner's usual addresses skip it. The client is the TCP peer; `X-Forwarded-For` (right-most entry) or `X-Real-IP` is used only
when the peer is loopback (the local proxy). `inbox unlock` clears all limits.
Known limit: a client that reaches the container's nginx directly (not through the proxy manager)
can set those headers itself. Restrict the container's port 80 to the proxy host to close that.

Every POST, and `PUT /api/config`, needs:

- an `Origin` matching the `Host` header or listed in `INBOX_ALLOWED_ORIGINS` (`X-Forwarded-Host` is ignored), and `Sec-Fetch-Site` absent or `same-origin`. Behind a proxy that rewrites `Host` (the container's nginx does), set `INBOX_ALLOWED_ORIGINS=https://<dashboard-host>`;
- the `x-inbox-csrf` header equal to the session's CSRF token.

## Inbox (`/api/inbox/*`, 404 while the flag file is absent)

GET and POST only (others 405). All need a session; a session waiting for re-enrolment gets 403 `reenrol_required`.

| Method | Path | Body / query |
|---|---|---|
| GET | `/api/inbox/items` | `view=wip|complete|all`, `assignee`, `priority=0,1`, `project`, `ready=1` |
| GET | `/api/inbox/items/<id>` | detail with micros, notes, links and history |
| GET | `/api/inbox/search` | `q` (max 200), `view` |
| GET | `/api/inbox/badge` | `{ count, label }` (label caps at `99+`) |
| POST | `/api/inbox/items` | new macro `{ title, description?, priority?, due_at?, project? }` |
| POST | `/api/inbox/items/<id>/<action>` | `micros`, `complete` (`cascade: { openMicros }` when micros are open), `reopen`, `assign`, `priority` (`reason`), `due`, `edit`, `flag`, `unflag`, `notes`, `links`, `seen`, `snooze` (`days: 1|7`) |

Every change except `notes`, `links`, `seen` and `snooze` takes the item's current `version`;
a stale version is refused with 409.

## Feature flag

`server.mjs inbox enable` creates `$INBOX_DATA_DIR/inbox-enabled`; `inbox disable` removes it.
The broker checks the file on each request, so no restart is needed.

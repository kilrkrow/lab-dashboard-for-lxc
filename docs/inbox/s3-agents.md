# Inbox S3: agent access (design)

Status: implemented in v0.3.0 on `feat/inbox-s3-agent-access`. Milestone: **Inbox S3: agent
access** (issues #16-#19; the ai-bus subscriber is #20, outside the milestone). Setup guide:
[agents.md](agents.md).

S1 shipped the data core with agent roles (`read`, `write`, `planner`) and a rule table
(`server/inbox/policy.ts`). S2 shipped the owner panel and owner login. Neither gave an agent a
way in: every `/api/inbox/*` route needs the owner's browser session. S3 adds that way in.

## Goals

1. An agent can read and work the inbox with a credential that is **its own**, limited by its
   scope, revocable, and never able to do owner-only things (complete, reopen, seen).
2. The abilities agents get are defined **once**, as data, and every adapter (MCP, REST, a future
   ai-bus subscriber) is generated from that one list, so they cannot drift apart.
3. Frontier models (Claude Code, Claude Desktop, Cursor) connect with no extra software: one MCP
   URL plus a bearer header.
4. Nothing in the inbox depends on ai-bus.

## Non-goals (S3)

- OAuth / dynamic client registration for MCP. Bearer tokens issued on the container are enough
  for one owner and a handful of agents.
- An owner UI for tokens. Tokens are managed from the container command line; a panel can come later.
- The ai-bus subscriber itself (see the last section).
- Acting on behalf of another identity. The existing `rejectForgedIdentity` rule stays: identity
  comes only from the credential.

## Layers

```
 Claude Code / Desktop / Cursor      curl, scripts           ai-bus subscriber (later)
            |                             |                            |
      POST /api/mcp                /api/inbox/* (REST)     GET/POST /api/inbox/capabilities
            \_____________________________|____________________________/
                                          |
                         Bearer token -> Actor { kind: 'agent', name, scope }
                                          |
                    capabilities.ts (one list: name, description, schema, run)
                                          |
                  actions.ts + policy.ts (unchanged rules, limits, audit)
```

## 1. Agent tokens

- Format: `ibx_<12 hex id>_<64 hex secret>`. The `ibx_` prefix makes leaked tokens easy to grep
  for and for secret scanners to match.
- Stored in a new table `agent_tokens` (schema v2): `id`, `agent`, `scope`, `hash` (SHA-256 of
  the secret; the secret is 256 random bits, so no slow hash is needed), `label`, `created_by`,
  `created_at`, `revoked_at`, `revoked_by`, `last_used_at`.
  - Rows are never deleted (B1). Triggers make every column immutable except `revoked_*` and
    `last_used_at`, and a revoked token can never be un-revoked.
  - `last_used_at` is written at most once a minute per token.
  - The export strips `hash`.
- A token belongs to a registered agent name. The scope is fixed at issue time; to change scope,
  issue a new token and revoke the old one.
- Owner command line (on the container):

  ```
  inbox token-issue <agent> <read|write|planner> [label]   # registers the agent if needed; prints the token once
  inbox token-list                                         # no secrets
  inbox token-revoke <token-id>
  inbox token-revoke --agent <agent>                      # every live token of that agent
  ```

  Issue and revoke write audit rows.
- Request handling: `Authorization: Bearer ibx_...`. When that header is present the request is an
  agent request, full stop: cookies are ignored, so a token can never ride on (or be confused with)
  the owner session. Unknown, malformed or revoked token: `401` with `WWW-Authenticate: Bearer`.
- No Origin or CSRF check for bearer requests: the token is not an ambient browser credential, and
  the API sends no CORS headers, so a web page cannot read responses anyway.
- The inbox feature flag still applies: with the inbox off, agent routes are `404` like the rest.

## 2. Capabilities (the one list)

`server/inbox/capabilities.ts` exports a list. Each entry:

| field | meaning |
|---|---|
| `name` | stable tool name, e.g. `inbox_claim` |
| `title`, `description` | written for a model: what it does, when to use it, the rules that bite (versions, owner-only steps) |
| `action` | the `policy.ts` action it performs, or none for reads |
| `inputSchema` | JSON Schema for the arguments |
| `run(ctx, actor, args)` | calls `actions.ts` / `query.ts` |

Visibility is derived from `policy.ts`, not restated: an entry is offered to a token only when the
rule for its action and scope is not `no` (reads are offered to every scope). So a `read` token
sees only the read tools, and nobody sees `complete`, `reopen` or `seen`.

Initial list:

| tool | action | read | write | planner |
|---|---|---|---|---|
| `inbox_whoami` | - | yes | yes | yes |
| `inbox_list` | - | yes | yes | yes |
| `inbox_get` | - | yes | yes | yes |
| `inbox_search` | - | yes | yes | yes |
| `inbox_create` | create_macro | | yes (P2/P3) | yes |
| `inbox_add_note` | add_note | | yes | yes |
| `inbox_add_link` | add_link | | yes | yes |
| `inbox_claim` | claim | | yes | yes |
| `inbox_release` | release | | own claim | yes |
| `inbox_flag_ready` | flag_ready | | if assignee | if assignee |
| `inbox_unflag_ready` | unflag_ready | | own flag | yes |
| `inbox_edit` | edit | | own items | own items |
| `inbox_create_micro` | create_micro | | | yes |
| `inbox_assign` | assign | | | yes |
| `inbox_set_priority` | set_priority | | | yes |
| `inbox_set_due` | set_due | | | yes |

Tool results are the same JSON the REST API returns. Errors keep the inbox error codes
(`stale_version` with `current`, `bad_id` with `suggestions`, `forbidden`, `limit`, ...), so a
model can recover: re-read on 409, use a suggested id, back off on `limit`.

## 3. Adapters

### MCP: `POST /api/mcp`

- MCP Streamable HTTP transport, stateless, JSON responses (no SSE stream; `GET` is `405`).
- Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
- `initialize` returns short `instructions` (what the inbox is, ids are exact, always pass the
  `version` you read, owner-only steps) so the guidance reaches the model without an AGENTS.md.
- Auth: the agent bearer token. If a browser `Origin` is sent it must be an allowed origin
  (DNS-rebinding guard from the MCP spec).
- Lives under `/api/` so the container's nginx and Nginx Proxy Manager forward it unchanged.

Client setup (Claude Code):

```
claude mcp add --transport http lab-inbox https://home.lan.monkiesaresm.art/api/mcp \
  --header "Authorization: Bearer ibx_..."
```

### REST

- `GET /api/inbox/capabilities`: the list visible to this token (name, title, description,
  inputSchema). This is what an ai-bus subscriber advertises.
- `POST /api/inbox/capabilities/<name>`: run one, body = arguments.
- The existing `/api/inbox/*` routes also accept a bearer token (curl-friendly), with two new
  routes agents need: `POST /api/inbox/items/<id>/claim` and `/release`.
- `GET /api/inbox/whoami`: `{ agent, scope, tools }`.

## 4. ai-bus (later, outside the inbox)

A subscriber process holds its own token (start with one identity, `ai-bus`, write scope),
reads `GET /api/inbox/capabilities`, advertises those on the bus, and forwards calls to
`POST /api/inbox/capabilities/<name>`. The requesting agent's name can go in note text as
information only. If per-agent credit is needed later, each agent's own token travels with its
bus message instead; the inbox needs no change for either.

## Security notes

- Owner-only actions are unreachable by any token (rule table), and no tool is generated for them.
- Agent input that claims an identity (`as`, `actor`, `agent`, ...) is still refused.
- Existing per-agent rate limits apply (10 macros/hour, 20 flags/hour). Token guessing is not
  rate limited: a 256-bit secret cannot be guessed.
- Token secrets are printed once and never stored or logged. Snapshots hold only hashes.
- Text written by agents is data. The owner panel already renders it as text only.

## Rollout

1. Schema v2 migration (snapshot first, automatic), token CLI, bearer auth.
2. Capabilities list + REST adapter.
3. MCP endpoint.
4. Deploy with `deploy-inbox.ps1`; smoke test read-only tools with a throwaway token, then revoke it.
5. Owner issues real tokens and adds the MCP server to each client.

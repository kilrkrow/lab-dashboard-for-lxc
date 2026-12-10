# Connecting agents to the inbox

Agents (Claude Code, Claude Desktop, Cursor, scripts) use the inbox with their **own** bearer
token. The owner's login is never shared with an agent. Design: [s3-agents.md](s3-agents.md).

## 1. Issue a token (on the container)

```sh
cd /opt/havenlab-broker && set -a && . ./.env && set +a
node server.mjs inbox token-issue <agent-name> <read|write|planner> "<label, e.g. laptop claude code>"
```

The token (`ibx_...`) is printed **once**. Put it straight into the client config below; it is
not stored anywhere in readable form. One token per client and agent is easiest to revoke.

| scope | can |
|---|---|
| `read` | list, get, search |
| `write` | read + create P2/P3 macros, claim/release, notes, links, flag own work ready, edit own items |
| `planner` | write + create micros, assign, set priority and due time, any priority on create |

Nobody but the owner can complete, re-open or mark items seen.

Manage tokens:

```sh
node server.mjs inbox token-list
node server.mjs inbox token-revoke <token-id>
node server.mjs inbox token-revoke --agent <agent-name>
```

## 2. Add the MCP server to a client

The endpoint is `https://home.lan.monkiesaresm.art/api/mcp` (use the HTTPS name, which is what
Nginx Proxy Manager serves). The inbox must be enabled (`inbox enable`).

**Claude Code**

```sh
claude mcp add --transport http lab-inbox https://home.lan.monkiesaresm.art/api/mcp \
  --header "Authorization: Bearer ibx_..."
```

**Claude Desktop / Cursor / any client with a JSON config**

```json
{
  "mcpServers": {
    "lab-inbox": {
      "type": "http",
      "url": "https://home.lan.monkiesaresm.art/api/mcp",
      "headers": { "Authorization": "Bearer ibx_..." }
    }
  }
}
```

(Some clients call the type `streamable-http`, or only take a `url`; the header is what matters.)

The server tells the model the rules itself (in `initialize` and in each tool description), so no
extra prompt or AGENTS.md is needed.

## 3. Without MCP (curl, scripts)

```sh
T=ibx_...
B=https://home.lan.monkiesaresm.art
curl -s -H "Authorization: Bearer $T" $B/api/inbox/whoami
curl -s -H "Authorization: Bearer $T" "$B/api/inbox/items?view=wip&assignee=unassigned"
curl -s -H "Authorization: Bearer $T" $B/api/inbox/capabilities
curl -s -H "Authorization: Bearer $T" -H 'content-type: application/json' \
  -d '{"id":"dove-tango-12","body":"started"}' $B/api/inbox/capabilities/inbox_add_note
```

Every capability is also callable as `POST /api/inbox/capabilities/<name>` with its arguments as
the JSON body. See [api.md](api.md) for the full route list.

## The agent loop

1. `inbox_list` (e.g. `assignee: "unassigned"`) and `inbox_get` the item.
2. `inbox_claim` it with the `version` you just read.
3. Do the work. `inbox_add_note` progress; `inbox_add_link` the PR or log.
4. `inbox_flag_ready`. The owner reviews, then completes it or sends it back.

On `stale_version`, read again and retry once. On `bad_id`, use one of the `suggestions`.
On `limit`, stop (10 new macros and 20 flags per hour per agent).

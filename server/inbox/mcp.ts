/**
 * MCP (Model Context Protocol) over Streamable HTTP, stateless, JSON responses only.
 * Generated entirely from capabilities.ts: tools/list = describe(actor), tools/call = invoke().
 * Transport, auth and Origin checks live in http.ts; this module only maps JSON-RPC messages.
 */
import type { Ctx } from './actions.js';
import { describe, INSTRUCTIONS, invoke } from './capabilities.js';
import { isInboxError } from './errors.js';
import type { Actor } from './policy.js';

export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

type Id = string | number | null;
interface Rpc { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
export interface RpcReply { jsonrpc: '2.0'; id: Id; result?: unknown; error?: { code: number; message: string; data?: unknown } }

const ok = (id: Id, result: unknown): RpcReply => ({ jsonrpc: '2.0', id, result });
const fail = (id: Id, code: number, message: string, data?: unknown): RpcReply =>
  ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });

const validId = (v: unknown): v is string | number => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

/** Handles one JSON-RPC message. Returns null for notifications (no reply). */
export function handleMessage(ctx: Ctx, actor: Actor, msg: unknown, serverVersion: string): RpcReply | null {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return fail(null, -32600, 'invalid request');
  const m = msg as Rpc;
  const isNotification = !('id' in m);
  if (!isNotification && !validId(m.id)) return fail(null, -32600, 'invalid request id');
  const id: Id = isNotification ? null : (m.id as string | number);
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return isNotification ? null : fail(id, -32600, 'invalid request');
  // Responses from the client (we never send requests) and notifications are accepted and ignored.
  if (isNotification) return null;
  const params = (m.params && typeof m.params === 'object' ? m.params : {}) as Record<string, unknown>;
  switch (m.method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      const protocolVersion = (MCP_VERSIONS as readonly unknown[]).includes(asked) ? asked : MCP_VERSIONS[0];
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'haven-lab-inbox', title: 'Haven Lab inbox', version: serverVersion },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, {
        tools: describe(actor).map((t) => ({
          name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
          annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false },
        })),
      });
    case 'tools/call': {
      const name = params.name;
      try {
        const out = invoke(ctx, actor, name, params.arguments);
        return ok(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false });
      } catch (e) {
        if (isInboxError(e, 'not_found') && /^no tool named/.test(e.message)) return fail(id, -32602, `unknown tool: ${String(name)}`);
        if (isInboxError(e)) {
          const error = { code: e.code, message: e.message, ...(Object.keys(e.details).length ? { details: e.details } : {}) };
          return ok(id, { content: [{ type: 'text', text: JSON.stringify({ error }, null, 2) }], structuredContent: { error }, isError: true });
        }
        throw e;
      }
    }
    default:
      return fail(id, -32601, `method not found: ${m.method}`);
  }
}

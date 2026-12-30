/**
 * POST to an MCP endpoint (`/api/mcp`, or `/api/mcp/<businessId>` for a business other than #1),
 * Streamable HTTP. See src/routes/api/mcp.ts.
 */
import { MCP_PROTOCOL_VERSION } from "./server";
import { mcpChallenge, originOf } from "../auth/mcp-http";
import { parseSessionTokenFromHeaders } from "../services/auth-service";
import { BodyTooLargeError } from "../request-body";
import { JSON_BODY_LIMIT, jsonResponse, UPLOAD_BODY_LIMIT } from "../rpc";
import type { OpResult } from "../ops/types";
import type { OpOutput } from "../ops";

type McpAuthorizeResult = OpOutput<"mcp.authorize">;
type McpHandleResult = OpOutput<"mcp.handle">;

export type McpHandlers = {
  /** Runs `mcp.authorize` to verify credentials/rate-limit/demo-mode before buffering > 1 MiB. */
  authorize: () => Promise<OpResult<McpAuthorizeResult>>;
  /** Runs `mcp.handle` (the route passes `callOp(request, "mcp.handle", { payload })`). */
  handle: (payload: unknown) => Promise<OpResult<McpHandleResult>>;
};

function mcpErrorResponse(request: Request, result: OpResult<unknown> & { ok: false }): Response {
  const headers = new Headers();
  for (const [name, value] of result.headers) headers.append(name, value);
  headers.set("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);

  if (result.status === 401 || (result.status === 429 && result.details?.authFailed === true)) {
    const origin = originOf(
      request.url,
      request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim(),
    );
    const sentToken = (request.headers.get("authorization") ?? "")
      .toLowerCase()
      .startsWith("bearer ");
    headers.set(
      "WWW-Authenticate",
      mcpChallenge(origin, {
        invalidToken: sentToken,
        path: new URL(request.url).pathname,
      }),
    );
  }
  const retryAfter = result.details?.retryAfterSeconds;
  if (result.status === 429 && typeof retryAfter === "number")
    headers.set("Retry-After", String(retryAfter));
  const { authFailed: _authFailed, ...publicDetails } = result.details ?? {};
  return jsonResponse(
    { ...publicDetails, ok: false, error: result.error },
    { status: result.status, headers },
  );
}

/**
 * Reads an MCP JSON body while keeping unauthenticated/rate-limited/demo requests from buffering
 * large payloads:
 * - No Authorization token or session cookie: runs `authorize()` without reading any body bytes.
 * - Normal bodies (<= 1 MiB): read directly so valid requests stay a single DO RPC round trip.
 * - Larger bodies (up to UPLOAD_BODY_LIMIT, for base64 receipts in `attach_expense_receipt`):
 *   runs `authorize()` before reading past 1 MiB (or before reading at all when Content-Length
 *   declares > 1 MiB).
 */
async function readMcpJson(
  request: Request,
  authorize: McpHandlers["authorize"],
): Promise<{ ok: true; payload: unknown } | { ok: false; response: Response }> {
  const hasCredentials = Boolean(
    parseSessionTokenFromHeaders({
      authorization: request.headers.get("authorization") ?? undefined,
      cookie: request.headers.get("cookie") ?? undefined,
    }),
  );
  if (!hasCredentials) {
    const auth = await authorize();
    if (!auth.ok) return { ok: false, response: mcpErrorResponse(request, auth) };
  }

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > UPLOAD_BODY_LIMIT) throw new BodyTooLargeError();

  let authorized = !hasCredentials;
  if (declared > JSON_BODY_LIMIT && !authorized) {
    const auth = await authorize();
    if (!auth.ok) return { ok: false, response: mcpErrorResponse(request, auth) };
    authorized = true;
  }

  let text = "";
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > UPLOAD_BODY_LIMIT) {
        await reader.cancel().catch(() => undefined);
        throw new BodyTooLargeError();
      }
      if (total > JSON_BODY_LIMIT && !authorized) {
        const auth = await authorize();
        if (!auth.ok) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, response: mcpErrorResponse(request, auth) };
        }
        authorized = true;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder().decode(out);
  }

  let payload: unknown = {};
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      return {
        ok: false,
        response: jsonResponse(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: request body must be valid JSON" },
          },
          { status: 400 },
        ),
      };
    }
  }
  return { ok: true, payload };
}

export async function mcpPost(request: Request, handlers: McpHandlers): Promise<Response> {
  const parsed = await readMcpJson(request, handlers.authorize);
  if (!parsed.ok) return parsed.response;

  const result = await handlers.handle(parsed.payload);
  if (!result.ok) return mcpErrorResponse(request, result);

  const headers = new Headers();
  for (const [name, value] of result.headers) headers.append(name, value);
  headers.set("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);

  if (result.data.kind === "accepted") {
    return new Response(null, { status: 202, headers });
  }
  return jsonResponse(result.data.body, { status: 200, headers });
}

/**
 * POST to an MCP endpoint (`/api/mcp`, or `/api/mcp/<businessId>` for a business other than #1),
 * Streamable HTTP. See src/routes/api/mcp.ts.
 */
import { MCP_MAX_BATCH, MCP_PROTOCOL_VERSION } from "./server";
import { mcpChallenge, originOf } from "../auth/mcp-http";
import { parseSessionTokenFromHeaders } from "../services/auth-service";
import { BodyTooLargeError, readLimitedBytes } from "../request-body";
import { JSON_BODY_LIMIT, jsonResponse, UPLOAD_BODY_LIMIT } from "../rpc";
import type { OpResult } from "../ops/types";
import type { OpOutput } from "../ops";

type McpAuthorizeResult = OpOutput<"mcp.authorize">;
type McpHandleResult = OpOutput<"mcp.handle">;
type HeaderList = ReadonlyArray<[string, string]>;

export type McpHandlers = {
  /** Runs `mcp.authorize` to verify credentials/rate-limit/demo-mode before buffering > 1 MiB. */
  authorize: () => Promise<OpResult<McpAuthorizeResult>>;
  /** Runs `mcp.handle` (the route passes `callOp(request, "mcp.handle", { payload })`). */
  handle: (payload: unknown) => Promise<OpResult<McpHandleResult>>;
};

class PreflightRejectedError extends Error {
  constructor(readonly response: Response) {
    super("MCP preflight rejected");
  }
}

function mergeHeaders(preflight: HeaderList, result: HeaderList = []): Headers {
  const headers = new Headers();
  const seen = new Set<string>();
  for (const [name, value] of [...preflight, ...result]) {
    const key = `${name.toLowerCase()}\u0000${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    headers.append(name, value);
  }
  headers.set("MCP-Protocol-Version", MCP_PROTOCOL_VERSION);
  return headers;
}

function mcpErrorResponse(
  request: Request,
  result: OpResult<unknown> & { ok: false },
  preflightHeaders: HeaderList = [],
): Response {
  const headers = mergeHeaders(preflightHeaders, result.headers);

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

function isAttachExpenseReceiptCall(msg: unknown): boolean {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  const req = msg as { method?: unknown; params?: unknown };
  if (req.method !== "tools/call") return false;
  if (!req.params || typeof req.params !== "object" || Array.isArray(req.params)) return false;
  return (req.params as { name?: unknown }).name === "attach_expense_receipt";
}

/**
 * Bodies over 1 MiB (up to UPLOAD_BODY_LIMIT) are only permitted for `attach_expense_receipt`:
 * either a single `tools/call` for `attach_expense_receipt`, or a JSON-RPC batch (within
 * MCP_MAX_BATCH) that includes at least one `attach_expense_receipt` call while all other messages
 * in the batch stay within 1 MiB.
 */
function allowsLargeMcpPayload(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    if (payload.length === 0 || payload.length > MCP_MAX_BATCH) return false;
    if (!payload.some(isAttachExpenseReceiptCall)) return false;
    const others = payload.filter((item) => !isAttachExpenseReceiptCall(item));
    return (
      others.length === 0 ||
      new TextEncoder().encode(JSON.stringify(others)).byteLength <= JSON_BODY_LIMIT
    );
  }
  return isAttachExpenseReceiptCall(payload);
}

/**
 * Reads an MCP JSON body while keeping unauthenticated/rate-limited/demo requests from buffering
 * large payloads and keeping non-receipt calls within the 1 MiB JSON default:
 * - No Authorization token or session cookie: runs `authorize()` without reading any body bytes.
 * - Normal bodies (<= 1 MiB): read directly so valid requests stay a single DO RPC round trip.
 * - Larger bodies (up to UPLOAD_BODY_LIMIT): runs `authorize()` before reading past 1 MiB (or
 *   before reading at all when Content-Length declares > 1 MiB), preserves any preflight headers
 *   (e.g. refreshed session Set-Cookie), and enforces `allowsLargeMcpPayload` after parsing.
 */
async function readMcpJson(
  request: Request,
  authorize: McpHandlers["authorize"],
): Promise<
  { ok: true; payload: unknown; preflightHeaders: HeaderList } | { ok: false; response: Response }
> {
  const preflightHeaders: Array<[string, string]> = [];
  let authorized = false;

  const ensureAuthorized = async () => {
    if (authorized) return;
    const auth = await authorize();
    if (!auth.ok) throw new PreflightRejectedError(mcpErrorResponse(request, auth));
    preflightHeaders.push(...auth.headers);
    authorized = true;
  };

  const hasCredentials = Boolean(
    parseSessionTokenFromHeaders({
      authorization: request.headers.get("authorization") ?? undefined,
      cookie: request.headers.get("cookie") ?? undefined,
    }),
  );

  let bytes: Uint8Array;
  try {
    if (!hasCredentials) await ensureAuthorized();
    bytes = await readLimitedBytes(request, UPLOAD_BODY_LIMIT, undefined, {
      threshold: JSON_BODY_LIMIT,
      beforeExceed: ensureAuthorized,
    });
  } catch (err) {
    if (err instanceof PreflightRejectedError) return { ok: false, response: err.response };
    if (err instanceof BodyTooLargeError && preflightHeaders.length > 0) {
      return {
        ok: false,
        response: jsonResponse(
          { ok: false, error: err.message },
          { status: 413, headers: mergeHeaders(preflightHeaders) },
        ),
      };
    }
    throw err;
  }

  const text = new TextDecoder().decode(bytes);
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
          { status: 400, headers: mergeHeaders(preflightHeaders) },
        ),
      };
    }
  }

  if (bytes.byteLength > JSON_BODY_LIMIT && !allowsLargeMcpPayload(payload)) {
    return {
      ok: false,
      response: jsonResponse(
        { ok: false, error: "Request body is too large" },
        { status: 413, headers: mergeHeaders(preflightHeaders) },
      ),
    };
  }

  return { ok: true, payload, preflightHeaders };
}

export async function mcpPost(request: Request, handlers: McpHandlers): Promise<Response> {
  const parsed = await readMcpJson(request, handlers.authorize);
  if (!parsed.ok) return parsed.response;

  const result = await handlers.handle(parsed.payload);
  if (!result.ok) return mcpErrorResponse(request, result, parsed.preflightHeaders);

  const headers = mergeHeaders(parsed.preflightHeaders, result.headers);
  if (result.data.kind === "accepted") {
    return new Response(null, { status: 202, headers });
  }
  return jsonResponse(result.data.body, { status: 200, headers });
}

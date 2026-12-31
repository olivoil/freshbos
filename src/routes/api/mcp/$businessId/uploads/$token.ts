import { createFileRoute } from "@tanstack/react-router";
import { isBusinessId } from "../../../../../server/business-id";
import { isBusinessMcpEndpoint } from "../../../../../server/business-routing";
import { handleMcpReceiptUpload } from "../../../../../server/mcp/upload-http";
import { INVALID_UPLOAD_TOKEN_ERROR } from "../../../../../server/ops/domain-files";
import { apiHandlers } from "../../../../../server/rpc";

/**
 * POST /api/mcp/:businessId/uploads/:token: single-use receipt upload link minted by the MCP tool
 * `create_expense_receipt_upload` for a business other than #1. Authenticates by token before
 * reading the body.
 */
export const Route = createFileRoute("/api/mcp/$businessId/uploads/$token")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        if (!isBusinessId(params.businessId) || !(await isBusinessMcpEndpoint(params.businessId))) {
          return new Response(JSON.stringify({ ok: false, error: INVALID_UPLOAD_TOKEN_ERROR }), {
            status: 404,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }
        return handleMcpReceiptUpload(request, params.token);
      },
    }),
  },
});

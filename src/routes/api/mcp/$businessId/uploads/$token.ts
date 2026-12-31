import { createFileRoute } from "@tanstack/react-router";
import { isBusinessId } from "../../../../../server/business-id";
import { isBusinessMcpEndpoint } from "../../../../../server/business-routing";
import { INVALID_UPLOAD_TOKEN_ERROR } from "../../../../../server/ops/domain-files";
import { readMultipartUpload } from "../../../../../server/ops/domain-http";
import { apiHandlers, callDb, callOp, opResponse } from "../../../../../server/rpc";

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
        const claimed = await callOp(request, "mcp.claimExpenseReceiptUpload", {
          token: params.token,
        });
        if (!claimed.ok) return opResponse(claimed);
        let upload: Awaited<ReturnType<typeof readMultipartUpload>>;
        try {
          upload = await readMultipartUpload(request);
        } catch (err) {
          await callOp(request, "mcp.releaseExpenseReceiptUpload", {
            claimToken: claimed.data.claimToken,
          }).catch(() => undefined);
          throw err;
        }
        return callDb(request, "mcp.uploadExpenseReceipt", {
          claimToken: claimed.data.claimToken,
          filename: upload.filename,
          bytes: upload.bytes,
        });
      },
    }),
  },
});

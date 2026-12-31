import { createFileRoute } from "@tanstack/react-router";
import { readMultipartUpload } from "../../../../server/ops/domain-http";
import { apiHandlers, callDb, callOp, opResponse } from "../../../../server/rpc";

/**
 * POST /api/mcp/uploads/:token: single-use receipt upload link minted by the MCP tool
 * `create_expense_receipt_upload` for business #1. Authenticates by token before reading the body.
 */
export const Route = createFileRoute("/api/mcp/uploads/$token")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const claimed = await callOp(request, "mcp.claimExpenseReceiptUpload", {
          token: params.token,
        });
        if (!claimed.ok) return opResponse(claimed);
        const upload = await readMultipartUpload(request);
        return callDb(request, "mcp.uploadExpenseReceipt", {
          claimToken: claimed.data.claimToken,
          filename: upload.filename,
          bytes: upload.bytes,
        });
      },
    }),
  },
});

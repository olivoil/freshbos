import { createFileRoute } from "@tanstack/react-router";
import { readUpload } from "../../../../server/ops/domain-http";
import { apiHandlers, callDb } from "../../../../server/rpc";

/**
 * POST /api/mcp/uploads/:token: single-use receipt upload link minted by the MCP tool
 * `create_expense_receipt_upload` for business #1. Authenticates by token only.
 */
export const Route = createFileRoute("/api/mcp/uploads/$token")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request, params }) => {
        const upload = await readUpload(request);
        return callDb(request, "mcp.uploadExpenseReceipt", {
          token: params.token,
          filename: upload.filename,
          bytes: upload.bytes,
        });
      },
    }),
  },
});

import { createFileRoute } from "@tanstack/react-router";
import { handleMcpReceiptUpload } from "../../../../server/mcp/upload-http";
import { apiHandlers } from "../../../../server/rpc";

/**
 * POST /api/mcp/uploads/:token: single-use receipt upload link minted by the MCP tool
 * `create_expense_receipt_upload` for business #1. Authenticates by token before reading the body.
 */
export const Route = createFileRoute("/api/mcp/uploads/$token")({
  server: {
    handlers: apiHandlers({
      POST: ({ request, params }) => handleMcpReceiptUpload(request, params.token),
    }),
  },
});

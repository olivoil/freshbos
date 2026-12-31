import { readMultipartUpload } from "../ops/domain-http";
import { callDb, callOp, opResponse } from "../rpc";

/**
 * Shared handler for `POST /api/mcp/uploads/:token` and `POST /api/mcp/:businessId/uploads/:token`.
 * Authenticates and atomically claims the single-use grant before reading the multipart body,
 * releasing the pending claim if reading or parsing the body fails.
 */
export async function handleMcpReceiptUpload(request: Request, token: string): Promise<Response> {
  const claimed = await callOp(request, "mcp.claimExpenseReceiptUpload", { token });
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
}

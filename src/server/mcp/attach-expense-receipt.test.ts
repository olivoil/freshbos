/**
 * MCP tool attach_expense_receipt: attaches a receipt file to an expense through the same
 * checks and storage as POST /api/files/upload. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupOwner() {
  t = createTestApp();
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

async function mcpPost(app: ReturnType<typeof createTestApp>, body: unknown, token?: string) {
  return app.request("POST", "/api/mcp", body, {
    Cookie: "",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  });
}

function pdf(label: string, size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(`%PDF-1.4 ${label}\n`));
  return bytes;
}

function png(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
}

function b64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function call(
  app: ReturnType<typeof createTestApp>,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await mcpPost(
    app,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    token,
  );
  return res;
}

async function createExpense(app: ReturnType<typeof createTestApp>, token: string) {
  const res = await call(app, token, "create_expense", {
    vendor: "Paper Supply Co.",
    amount: 18.25,
    date: "2026-04-02",
    currencyCode: "USD",
    notes: "Printer paper",
  });
  expect(res.json.result.isError).toBeUndefined();
  return JSON.parse(res.json.result.content[0].text).data.sourceId as string;
}

function receipts(app: ReturnType<typeof createTestApp>, expenseSourceId: string) {
  return app.sqlite
    .prepare(
      "SELECT f.source_id AS sourceId, f.original_filename AS filename, f.media_type AS mediaType FROM expense_attachments ea JOIN files f ON f.source_id = ea.file_source_id WHERE ea.expense_source_id = ?",
    )
    .all(expenseSourceId) as Array<{ sourceId: string; filename: string; mediaType: string }>;
}

describe("MCP attach_expense_receipt", () => {
  it("lists the tool and attaches a receipt to an expense", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;

    const list = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
    const tool = list.json.result.tools.find(
      (item: { name: string }) => item.name === "attach_expense_receipt",
    );
    expect(tool).toBeTruthy();
    expect(tool.inputSchema.required).toEqual([
      "expenseSourceId",
      "filename",
      "mimeType",
      "content",
    ]);
    expect(tool.description).toMatch(/replace: true/);

    const expenseId = await createExpense(app, token);
    const attached = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      mimeType: "application/pdf",
      content: b64(pdf("first")),
    });
    expect(attached.status).toBe(200);
    expect(attached.json.result.isError).toBeUndefined();
    const payload = JSON.parse(attached.json.result.content[0].text);
    expect(payload.ok).toBe(true);
    expect(payload.data).toMatchObject({
      originalFilename: "receipt.pdf",
      mediaType: "application/pdf",
      byteLength: 64,
    });
    expect(payload.data.sourceId).toBeTruthy();
    expect(Object.keys(payload.data).filter((k) => k.includes("_"))).toEqual([]);
    expect(receipts(app, expenseId)).toEqual([
      { sourceId: payload.data.sourceId, filename: "receipt.pdf", mediaType: "application/pdf" },
    ]);
  });

  it("refuses to overwrite an existing receipt unless replace is true", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const first = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "first.pdf",
      mimeType: "application/pdf",
      content: b64(pdf("first")),
    });
    const firstId = JSON.parse(first.json.result.content[0].text).data.sourceId;

    const refused = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "second.png",
      mimeType: "image/png",
      content: b64(png()),
    });
    expect(refused.json.result.isError).toBe(true);
    expect(refused.json.result.content[0].text).toMatch(/already has a receipt/);
    expect(receipts(app, expenseId)).toEqual([
      { sourceId: firstId, filename: "first.pdf", mediaType: "application/pdf" },
    ]);

    const replaced = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "second.png",
      mimeType: "application/pdf",
      content: b64(png()),
      replace: true,
    });
    expect(replaced.json.result.isError).toBeUndefined();
    const second = JSON.parse(replaced.json.result.content[0].text).data;
    expect(second).toMatchObject({ originalFilename: "second.png", mediaType: "image/png" });
    expect(receipts(app, expenseId)).toEqual([
      { sourceId: second.sourceId, filename: "second.png", mediaType: "image/png" },
    ]);
    // The previous receipt is detached, not deleted: it stays in Uploads.
    const kept = app.sqlite
      .prepare("SELECT source_id FROM files WHERE source_id = ?")
      .get(firstId) as { source_id: string } | undefined;
    expect(kept?.source_id).toBe(firstId);
  });

  it("rejects a disallowed type, a file over 10 MB, invalid base64, and a missing expense", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const badType = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "notes.txt",
      mimeType: "application/pdf",
      content: b64(new TextEncoder().encode("not a receipt")),
    });
    expect(badType.json.result.isError).toBe(true);
    expect(badType.json.result.content[0].text).toMatch(/PDF|PNG|type/i);

    const tooBig = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "huge.pdf",
      mimeType: "application/pdf",
      content: b64(pdf("huge", 10 * 1024 * 1024 + 1)),
    });
    expect(tooBig.status).toBe(200);
    expect(tooBig.json.result.isError).toBe(true);
    expect(tooBig.json.result.content[0].text).toMatch(/too large/i);

    const bad64 = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      mimeType: "application/pdf",
      content: "%%%not-base64%%%",
    });
    expect(bad64.json.result.isError).toBe(true);
    expect(bad64.json.result.content[0].text).toMatch(/No file payload/);

    const missing = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: "missing-expense",
      filename: "receipt.pdf",
      mimeType: "application/pdf",
      content: b64(pdf("missing")),
    });
    expect(missing.json.result.isError).toBe(true);
    expect(missing.json.result.content[0].text).toMatch(/expense not found/);
    expect(receipts(app, expenseId)).toEqual([]);
  });

  it("accepts a receipt whose base64 body is larger than the usual 1 MB JSON limit", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);
    const size = 2 * 1024 * 1024;
    const attached = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "scan.pdf",
      mimeType: "application/pdf",
      content: b64(pdf("scan", size)),
    });
    expect(attached.status).toBe(200);
    expect(attached.json.result.isError).toBeUndefined();
    const payload = JSON.parse(attached.json.result.content[0].text);
    expect(payload.data.byteLength).toBe(size);
  });

  it("refuses a read-only token and a role without expense write access", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const { token: roToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "RO", readOnly: true })
    ).json;
    const roList = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, roToken);
    const roNames: string[] = roList.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(roNames).not.toContain("attach_expense_receipt");

    const roWrite = await call(app, roToken, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      mimeType: "application/pdf",
      content: b64(pdf("ro")),
    });
    expect(roWrite.json.result.isError).toBe(true);
    expect(roWrite.json.result.content[0].text).toMatch(/read-only/i);

    const invited = await app.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Dev",
      email: "casey@example.com",
      role: "contractor",
    });
    expect(invited.status).toBe(201);
    const inviteToken = new URL(invited.json.inviteUrl).searchParams.get("reset")!;
    app.setCookie("");
    const accepted = await app.request("POST", "/api/auth/reset-password", {
      token: inviteToken,
      password: "ContractorPassword123!",
    });
    expect(accepted.status).toBe(200);
    const contractorTokenRes = await app.request("POST", "/api/auth/tokens", {
      name: "Contractor MCP",
    });
    expect(contractorTokenRes.status).toBe(201);
    const contractorToken: string = contractorTokenRes.json.token;

    const denied = await call(app, contractorToken, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      mimeType: "application/pdf",
      content: b64(pdf("contractor")),
    });
    expect(denied.json.result.isError).toBe(true);
    expect(receipts(app, expenseId)).toEqual([]);
  });
});

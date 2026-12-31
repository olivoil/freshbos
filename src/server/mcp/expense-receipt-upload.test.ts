/**
 * End-to-end tests for MCP expense receipt upload links (`create_expense_receipt_upload` and
 * `POST /api/mcp[/<businessId>]/uploads/<token>`).
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { MAX_UPLOAD_BYTES } from "../file-storage";
import { INVALID_UPLOAD_TOKEN_ERROR } from "../ops/domain-files";
import { API_FAILED_AUTH_LIMIT, MCP_UPLOAD_TOKEN_TTL_MS } from "../services/auth-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { scrubUrl } from "../../shared/error-scrub";

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

// Minimal valid PDF and PNG payloads that pass magic-byte sniffing.
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

type TestApp = ReturnType<typeof createTestApp>;
const openApps: TestApp[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (openApps.length) openApps.pop()?.close();
});

async function setupOwner(envOverrides?: Parameters<typeof createTestApp>[0]) {
  const app = createTestApp(envOverrides);
  openApps.push(app);
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status).toBe(200);
  return app;
}

async function createPat(app: TestApp, opts: { name: string; readOnly?: boolean }) {
  const res = await app.request("POST", "/api/auth/tokens", {
    name: opts.name,
    readOnly: opts.readOnly ?? false,
  });
  expect(res.status).toBe(201);
  return String(res.json.token);
}

async function createExpense(
  app: TestApp,
  body: Record<string, unknown> = { vendor: "Office Depot", amount: 42.5, date: "2026-04-01" },
) {
  const res = await app.request("POST", "/api/expenses", body);
  expect(res.status).toBe(201);
  return String(res.json.data.sourceId);
}

async function addTeamMember(
  app: TestApp,
  input: {
    firstName: string;
    lastName: string;
    email: string;
    role: string;
    customPermissions?: {
      modules?: Record<string, boolean>;
      capabilities?: Record<string, boolean>;
    };
    clientAccess?: { mode: "all" | "specific"; clientIds: string[] };
  },
) {
  const res = await app.request("POST", "/api/team-members", input);
  expect(res.status).toBe(201);
  const member = res.json.data;
  const userSourceId = String(member.userSourceId);
  const cookie = app.sessionCookie(userSourceId);
  const patRes = await app.request(
    "POST",
    "/api/auth/tokens",
    { name: `${input.firstName} MCP`, readOnly: false },
    { Cookie: cookie },
  );
  expect(patRes.status).toBe(201);
  return {
    id: String(member.sourceId),
    userSourceId,
    cookie,
    token: String(patRes.json.token),
  };
}

async function mcpCall(
  app: TestApp,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  path = "/api/mcp",
) {
  return app.request(
    "POST",
    path,
    { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) },
    { Cookie: "", Authorization: `Bearer ${token}` },
  );
}

async function callUploadTool(
  app: TestApp,
  token: string,
  args: Record<string, unknown>,
  path = "/api/mcp",
) {
  const res = await mcpCall(
    app,
    token,
    "tools/call",
    { name: "create_expense_receipt_upload", arguments: args },
    path,
  );
  expect(res.status).toBe(200);
  const text = String(res.json.result?.content?.[0]?.text ?? "");
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Plain error message
  }
  return {
    isError: Boolean(res.json.result?.isError),
    text,
    data: parsed,
    raw: res.json,
  };
}

function multipartBody(
  filename: string,
  bytes: Uint8Array,
  type = "application/octet-stream",
  fieldName = "file",
) {
  const form = new FormData();
  form.append(fieldName, new File([bytes as BlobPart], filename, { type }));
  return form;
}

async function uploadToLink(
  app: TestApp,
  uploadUrl: string,
  body?: BodyInit,
  headers: Record<string, string> = {},
) {
  const res = await app.app.request(uploadUrl, {
    method: "POST",
    headers,
    body,
  });
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, json, headers: res.headers };
}

function createStoragePause(app: TestApp) {
  const originalPut = app.storage.put.bind(app.storage);
  let onPutStarted!: () => void;
  let releasePut!: () => void;
  const putStarted = new Promise<void>((resolve) => {
    onPutStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releasePut = resolve;
  });
  let pausedOnce = false;
  app.storage.put = async (key, bytes, contentType) => {
    if (!pausedOnce) {
      pausedOnce = true;
      onPutStarted();
      await gate;
    }
    return originalPut(key, bytes, contentType);
  };
  return {
    putStarted,
    releasePut,
    restore() {
      app.storage.put = originalPut;
    },
  };
}

describe("MCP expense receipt upload links", () => {
  it("mints a single-use upload link for the owner, uploads a receipt, and serves stored bytes", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    // Tool is listed with guidance never to paste/encode binary files in tool calls.
    const listRes = await mcpCall(app, token, "tools/list");
    expect(listRes.status).toBe(200);
    const tool = (listRes.json.result.tools as Array<any>).find(
      (item) => item.name === "create_expense_receipt_upload",
    );
    expect(tool).toBeDefined();
    expect(tool.description).toMatch(/multipart/i);
    expect(tool.description).toMatch(/never.*base64|never.*paste/i);

    // Mint upload link.
    const minted = await callUploadTool(app, token, { expenseSourceId });
    expect(minted.isError).toBe(false);
    expect(minted.data).toMatchObject({
      method: "POST",
      field: "file",
      maxBytes: MAX_UPLOAD_BYTES,
    });
    expect(minted.data.uploadUrl).toMatch(
      /^https:\/\/books\.example\.com\/api\/mcp\/uploads\/[A-Za-z0-9_-]+$/,
    );
    expect(minted.data.example).toBe(`curl -F file=@receipt.pdf ${minted.data.uploadUrl}`);
    expect(minted.data.allowedTypes).toContain("application/pdf");
    expect(Date.parse(minted.data.expiresAt)).toBeGreaterThan(Date.now());

    // Only the SHA-256 hash is stored in SQLite, never the raw token.
    const rawUploadToken = String(minted.data.uploadUrl).split("/").pop()!;
    const rows = app.sqlite
      .prepare(
        "SELECT token_hash, user_source_id, expense_source_id, replace_existing FROM mcp_upload_tokens",
      )
      .all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toBe(sha256Hex(rawUploadToken));
    expect(JSON.stringify(rows)).not.toContain(rawUploadToken);

    // Upload directly via multipart HTTP without cookies or Authorization (also CSRF-exempt).
    const uploaded = await uploadToLink(
      app,
      minted.data.uploadUrl,
      multipartBody("coffee-receipt.pdf", PDF_BYTES, "application/pdf"),
      { Origin: "https://external-agent.example" },
    );
    expect(uploaded.status).toBe(201);
    expect(uploaded.json).toMatchObject({
      ok: true,
      data: {
        originalFilename: "coffee-receipt.pdf",
        mediaType: "application/pdf",
        byteLength: PDF_BYTES.byteLength,
        expenseSourceId,
      },
    });
    const fileSourceId = String(uploaded.json.data.sourceId);

    // Expense has_receipt is set and stored bytes match byte-for-byte.
    const expenseRes = await app.request("GET", `/api/expenses/${expenseSourceId}`);
    expect(expenseRes.status).toBe(200);
    expect(expenseRes.json.data.expense.has_receipt).toBe(1);
    expect(expenseRes.json.data.attachments).toHaveLength(1);
    expect(expenseRes.json.data.attachments[0].file_source_id).toBe(fileSourceId);

    const contentRes = await app.app.request(
      `https://books.example.com/api/files/${encodeURIComponent(fileSourceId)}/content`,
      { headers: { Cookie: app.getCookie() } },
    );
    expect(contentRes.status).toBe(200);
    expect(new Uint8Array(await contentRes.arrayBuffer())).toEqual(PDF_BYTES);
  });

  it("hides and refuses create_expense_receipt_upload for read-only tokens", async () => {
    const app = await setupOwner();
    const roToken = await createPat(app, { name: "Read Only MCP", readOnly: true });
    const expenseSourceId = await createExpense(app);

    const listRes = await mcpCall(app, roToken, "tools/list");
    expect(
      (listRes.json.result.tools as Array<any>).some(
        (item) => item.name === "create_expense_receipt_upload",
      ),
    ).toBe(false);

    const call = await callUploadTool(app, roToken, { expenseSourceId });
    expect(call.isError).toBe(true);
    expect(call.text).toMatch(/read-only/i);
  });

  it("allows an employee to upload for their own expense but refuses another member's expense", async () => {
    const app = await setupOwner();
    const ownerExpenseId = await createExpense(app, {
      vendor: "Owner Cafe",
      amount: 18,
      date: "2026-04-02",
    });
    const employee = await addTeamMember(app, {
      firstName: "Alex",
      lastName: "Rivera",
      email: "alex@example.com",
      role: "employee",
    });

    const ownRes = await app.request(
      "POST",
      "/api/expenses",
      { vendor: "Transit Pass", amount: 25, date: "2026-04-02" },
      { Cookie: employee.cookie },
    );
    expect(ownRes.status).toBe(201);
    const ownExpenseId = String(ownRes.json.data.sourceId);

    // Employee can mint and upload for their own expense.
    const ownMint = await callUploadTool(app, employee.token, { expenseSourceId: ownExpenseId });
    expect(ownMint.isError).toBe(false);
    const ownUpload = await uploadToLink(
      app,
      ownMint.data.uploadUrl,
      multipartBody("transit.png", PNG_BYTES, "image/png"),
    );
    expect(ownUpload.status).toBe(201);

    // Employee cannot mint a link for the owner's expense.
    const otherMint = await callUploadTool(app, employee.token, {
      expenseSourceId: ownerExpenseId,
    });
    expect(otherMint.isError).toBe(true);
    expect(otherMint.text).toMatch(/expense not found/i);
  });

  it("hides and refuses the tool for an invoices-only role", async () => {
    const app = await setupOwner();
    const expenseSourceId = await createExpense(app);

    const invoicesOnly = await addTeamMember(app, {
      firstName: "Pat",
      lastName: "Billing",
      email: "pat@example.com",
      role: "manager",
      customPermissions: {
        modules: { invoices: true, expenses: false },
      },
    });

    const listRes = await mcpCall(app, invoicesOnly.token, "tools/list");
    expect(
      (listRes.json.result.tools as Array<any>).some(
        (item) => item.name === "create_expense_receipt_upload",
      ),
    ).toBe(false);

    const call = await callUploadTool(app, invoicesOnly.token, { expenseSourceId });
    expect(call.isError).toBe(true);
    expect(call.text).toMatch(/expenses|access denied|permission/i);
  });

  it("enforces Client Access restrictions", async () => {
    const app = await setupOwner();
    const clientARes = await app.request("POST", "/api/resources/clients", {
      organization: "Client Alpha LLC",
      email: "alpha@example.com",
    });
    const clientBRes = await app.request("POST", "/api/resources/clients", {
      organization: "Client Beta LLC",
      email: "beta@example.com",
    });
    const clientAId = String(clientARes.json.data.sourceId);
    const clientBId = String(clientBRes.json.data.sourceId);

    const expenseA = await createExpense(app, {
      vendor: "Alpha Supplies",
      amount: 50,
      date: "2026-04-03",
      clientSourceId: clientAId,
    });
    const expenseB = await createExpense(app, {
      vendor: "Beta Supplies",
      amount: 60,
      date: "2026-04-03",
      clientSourceId: clientBId,
    });

    const restricted = await addTeamMember(app, {
      firstName: "Sam",
      lastName: "Scoped",
      email: "sam@example.com",
      role: "admin",
      clientAccess: { mode: "specific", clientIds: [clientAId] },
    });

    const hiddenMint = await callUploadTool(app, restricted.token, { expenseSourceId: expenseB });
    expect(hiddenMint.isError).toBe(true);
    expect(hiddenMint.text).toMatch(/expense not found/i);

    const visibleMint = await callUploadTool(app, restricted.token, { expenseSourceId: expenseA });
    expect(visibleMint.isError).toBe(false);
    const upload = await uploadToLink(
      app,
      visibleMint.data.uploadUrl,
      multipartBody("alpha.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(upload.status).toBe(201);
  });

  it("refuses soft-deleted expenses before minting, before upload, and mid-flight during storage", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });

    // 1. Deleted before minting.
    const deletedBeforeMint = await createExpense(app);
    const del1 = await app.request("DELETE", `/api/expenses/${deletedBeforeMint}`);
    expect(del1.status).toBe(200);
    const mintDeleted = await callUploadTool(app, token, { expenseSourceId: deletedBeforeMint });
    expect(mintDeleted.isError).toBe(true);
    expect(mintDeleted.text).toMatch(/expense not found/i);

    // 2. Deleted between link creation and upload.
    const deletedBeforeUpload = await createExpense(app);
    const minted2 = await callUploadTool(app, token, { expenseSourceId: deletedBeforeUpload });
    expect(minted2.isError).toBe(false);
    const del2 = await app.request("DELETE", `/api/expenses/${deletedBeforeUpload}`);
    expect(del2.status).toBe(200);

    const upload2 = await uploadToLink(
      app,
      minted2.data.uploadUrl,
      multipartBody("late.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(upload2.status).toBe(404);
    expect(app.storage.objects.size).toBe(0);
    expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 0 });

    // 3. Deleted mid-flight while storage.put is running — stored file row and blob are cleaned up.
    const deletedMidFlight = await createExpense(app);
    const minted3 = await callUploadTool(app, token, { expenseSourceId: deletedMidFlight });
    expect(minted3.isError).toBe(false);
    const pause = createStoragePause(app);
    try {
      const uploadPromise = uploadToLink(
        app,
        minted3.data.uploadUrl,
        multipartBody("race.pdf", PDF_BYTES, "application/pdf"),
      );
      await pause.putStarted;
      const del3 = await app.request("DELETE", `/api/expenses/${deletedMidFlight}`);
      expect(del3.status).toBe(200);
      pause.releasePut();
      const upload3 = await uploadPromise;
      expect(upload3.status).toBe(404);
      expect(app.storage.objects.size).toBe(0);
      expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 0 });
    } finally {
      pause.restore();
    }
  });

  it("refuses overwriting an existing receipt unless replace is true, and cleans up concurrent replace:false races", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    // Invalid replace type gets a clear 400 error.
    const badReplace = await callUploadTool(app, token, {
      expenseSourceId,
      replace: "yes",
    });
    expect(badReplace.isError).toBe(true);
    expect(badReplace.text).toMatch(/replace must be a boolean/i);

    // Two replace:false links minted before any receipt exists; second upload loses the race cleanly.
    const link1 = await callUploadTool(app, token, { expenseSourceId });
    const link2 = await callUploadTool(app, token, { expenseSourceId });
    expect(link1.isError).toBe(false);
    expect(link2.isError).toBe(false);

    const pause = createStoragePause(app);
    try {
      const firstUpload = uploadToLink(
        app,
        link1.data.uploadUrl,
        multipartBody("first.pdf", PDF_BYTES, "application/pdf"),
      );
      await pause.putStarted;
      // Second upload finishes while first is paused inside storage.put.
      const secondUpload = await uploadToLink(
        app,
        link2.data.uploadUrl,
        multipartBody("winner.png", PNG_BYTES, "image/png"),
      );
      expect(secondUpload.status).toBe(201);
      pause.releasePut();

      const firstRes = await firstUpload;
      expect(firstRes.status).toBe(409);
      expect(firstRes.json.error).toMatch(/replace: true/i);
      // Only the winning upload's file row and blob remain.
      expect(app.storage.objects.size).toBe(1);
      expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 1 });
    } finally {
      pause.restore();
    }

    // Minting without replace: true is refused now that a receipt is attached.
    const blockedMint = await callUploadTool(app, token, { expenseSourceId });
    expect(blockedMint.isError).toBe(true);
    expect(blockedMint.text).toMatch(/replace: true/i);

    // Minting with replace: true succeeds and swaps the active receipt.
    const replaceMint = await callUploadTool(app, token, { expenseSourceId, replace: true });
    expect(replaceMint.isError).toBe(false);
    const replaced = await uploadToLink(
      app,
      replaceMint.data.uploadUrl,
      multipartBody("replacement.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(replaced.status).toBe(201);
    const contentRes = await app.app.request(
      `https://books.example.com/api/files/${encodeURIComponent(expenseSourceId)}/content`,
      { headers: { Cookie: app.getCookie() } },
    );
    expect(contentRes.status).toBe(200);
    expect(new Uint8Array(await contentRes.arrayBuffer())).toEqual(PDF_BYTES);
  });

  it("consumes tokens atomically so reuse (sequential or concurrent) returns 404 with no detail leaked", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });

    // Sequential reuse
    const expense1 = await createExpense(app);
    const minted1 = await callUploadTool(app, token, { expenseSourceId: expense1 });
    expect(minted1.isError).toBe(false);
    const first = await uploadToLink(
      app,
      minted1.data.uploadUrl,
      multipartBody("r1.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(first.status).toBe(201);

    const replay = await uploadToLink(
      app,
      minted1.data.uploadUrl,
      multipartBody("r2.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(replay.status).toBe(404);
    expect(replay.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);

    // Unknown token returns the exact same error message
    const unknown = await uploadToLink(
      app,
      "https://books.example.com/api/mcp/uploads/not-a-real-upload-token-1234567890",
      multipartBody("r3.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(unknown.status).toBe(404);
    expect(unknown.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);

    // Concurrent use of one token: exactly one succeeds, the other gets 404
    const expense2 = await createExpense(app);
    const minted2 = await callUploadTool(app, token, { expenseSourceId: expense2 });
    expect(minted2.isError).toBe(false);
    const [a, b] = await Promise.all([
      uploadToLink(
        app,
        minted2.data.uploadUrl,
        multipartBody("c1.pdf", PDF_BYTES, "application/pdf"),
      ),
      uploadToLink(
        app,
        minted2.data.uploadUrl,
        multipartBody("c2.pdf", PDF_BYTES, "application/pdf"),
      ),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([201, 404]);
  });

  it("rejects an expired token with 404", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    const minted = await callUploadTool(app, token, { expenseSourceId });
    expect(minted.isError).toBe(false);

    vi.advanceTimersByTime(MCP_UPLOAD_TOKEN_TTL_MS + 1000);

    const res = await uploadToLink(
      app,
      minted.data.uploadUrl,
      multipartBody("expired.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(res.status).toBe(404);
    expect(res.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
  });

  it("isolates upload tokens per business and supports the per-business MCP upload path", async () => {
    const biz1 = await setupOwner();
    const biz2 = createSecondBusiness(biz1, "Globex Ltd.");
    openApps.push(biz2);
    const setup2 = await biz2.request("POST", "/api/setup", {
      business: { ...TEST_BUSINESS, name: "Globex Ltd." },
      owner: TEST_OWNER,
    });
    expect(setup2.status).toBe(200);

    const biz1Token = await createPat(biz1, { name: "Biz 1 MCP" });
    const biz2Token = await createPat(biz2, { name: "Biz 2 MCP" });
    const biz1Expense = await createExpense(biz1);
    const biz2Expense = await createExpense(biz2);

    const biz1Id = biz1.world.directory.service.registerBusiness("primary", "").businessId;
    const biz2Id = biz2.businessId!;

    // Business #2 mints a per-business upload URL and uploads to business #2.
    const mint2 = await callUploadTool(
      biz2,
      biz2Token,
      { expenseSourceId: biz2Expense },
      `/api/mcp/${biz2Id}`,
    );
    expect(mint2.isError).toBe(false);
    expect(mint2.data.uploadUrl).toMatch(
      new RegExp(`^https://books\\.example\\.com/api/mcp/${biz2Id}/uploads/[A-Za-z0-9_-]+$`),
    );

    // Business #2's token fails on business #1's upload path even with X-BosBooks-Business set.
    const biz2RawToken = String(mint2.data.uploadUrl).split("/").pop()!;
    const wrongPath = await uploadToLink(
      biz1,
      `https://books.example.com/api/mcp/uploads/${biz2RawToken}`,
      multipartBody("wrong.pdf", PDF_BYTES, "application/pdf"),
      { "X-BosBooks-Business": biz2Id },
    );
    expect(wrongPath.status).toBe(404);
    expect(wrongPath.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);

    // And the legitimate business #2 upload URL still works (it wasn't consumed by biz1).
    const okBiz2 = await uploadToLink(
      biz1,
      mint2.data.uploadUrl,
      multipartBody("biz2.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(okBiz2.status).toBe(201);
    expect(biz2.storage.objects.size).toBe(1);
    expect(biz1.storage.objects.size).toBe(0);

    // Business #1's token fails on business #2's upload path and on /api/mcp/<biz1Id>/uploads/:token.
    const mint1 = await callUploadTool(biz1, biz1Token, { expenseSourceId: biz1Expense });
    expect(mint1.isError).toBe(false);
    const biz1RawToken = String(mint1.data.uploadUrl).split("/").pop()!;

    const crossBiz = await uploadToLink(
      biz1,
      `https://books.example.com/api/mcp/${biz2Id}/uploads/${biz1RawToken}`,
      multipartBody("cross.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(crossBiz.status).toBe(404);
    expect(crossBiz.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);

    const biz1ById = await uploadToLink(
      biz1,
      `https://books.example.com/api/mcp/${biz1Id}/uploads/${biz1RawToken}`,
      multipartBody("biz1-id.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(biz1ById.status).toBe(404);
    expect(biz1ById.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
  });

  it("refuses unsupported file types (415) and files over 10 MB (413)", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    // Bad file type
    const mintBadType = await callUploadTool(app, token, { expenseSourceId });
    expect(mintBadType.isError).toBe(false);
    const badType = await uploadToLink(
      app,
      mintBadType.data.uploadUrl,
      multipartBody("notes.txt", new TextEncoder().encode("not a receipt"), "text/plain"),
    );
    expect(badType.status).toBe(415);
    expect(app.storage.objects.size).toBe(0);

    // Over 10 MB refused before reaching storage
    const mintTooBig = await callUploadTool(app, token, { expenseSourceId });
    expect(mintTooBig.isError).toBe(false);
    const oversized = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    oversized.set(PDF_BYTES, 0);
    const tooBig = await uploadToLink(
      app,
      mintTooBig.data.uploadUrl,
      multipartBody("huge.pdf", oversized, "application/pdf"),
    );
    expect(tooBig.status).toBe(413);
    expect(tooBig.json.error).toMatch(/10 MB/i);
    expect(app.storage.objects.size).toBe(0);
  });

  it("revalidates member status and Client Access between link creation and upload (and mid-flight)", async () => {
    const app = await setupOwner();
    const clientA = String(
      (
        await app.request("POST", "/api/resources/clients", {
          organization: "Northwind Co",
          email: "north@example.com",
        })
      ).json.data.sourceId,
    );
    const clientB = String(
      (
        await app.request("POST", "/api/resources/clients", {
          organization: "Southwind Co",
          email: "south@example.com",
        })
      ).json.data.sourceId,
    );
    const restricted = await addTeamMember(app, {
      firstName: "Taylor",
      lastName: "Admin",
      email: "taylor@example.com",
      role: "admin",
      clientAccess: { mode: "specific", clientIds: [clientA] },
    });

    // 1. Expense reassigned to out-of-scope client between mint and upload.
    const exp1 = await createExpense(app, {
      vendor: "Hotel",
      amount: 120,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint1 = await callUploadTool(app, restricted.token, { expenseSourceId: exp1 });
    expect(mint1.isError).toBe(false);
    const reassign1 = await app.request("PUT", `/api/expenses/${exp1}`, {
      clientSourceId: clientB,
    });
    expect(reassign1.status).toBe(200);

    const res1 = await uploadToLink(
      app,
      mint1.data.uploadUrl,
      multipartBody("hotel.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(res1.status).toBe(404);
    expect(app.storage.objects.size).toBe(0);

    // 2. Expense reassigned to out-of-scope client mid-flight during storage.put — cleans up blob + row.
    const exp2 = await createExpense(app, {
      vendor: "Flight",
      amount: 340,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint2 = await callUploadTool(app, restricted.token, { expenseSourceId: exp2 });
    expect(mint2.isError).toBe(false);
    const pause = createStoragePause(app);
    try {
      const uploadPromise = uploadToLink(
        app,
        mint2.data.uploadUrl,
        multipartBody("flight.pdf", PDF_BYTES, "application/pdf"),
      );
      await pause.putStarted;
      const reassign2 = await app.request("PUT", `/api/expenses/${exp2}`, {
        clientSourceId: clientB,
      });
      expect(reassign2.status).toBe(200);
      pause.releasePut();

      const res2 = await uploadPromise;
      expect(res2.status).toBe(404);
      expect(app.storage.objects.size).toBe(0);
      expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 0 });
    } finally {
      pause.restore();
    }

    // 3. Member loses Expenses permission between mint and upload.
    const exp3 = await createExpense(app, {
      vendor: "Lunch",
      amount: 35,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint3 = await callUploadTool(app, restricted.token, { expenseSourceId: exp3 });
    expect(mint3.isError).toBe(false);
    const demote = await app.request("PUT", `/api/team-members/${restricted.id}`, {
      role: "manager",
      customPermissions: { modules: { expenses: false } },
    });
    expect(demote.status).toBe(200);

    const res3 = await uploadToLink(
      app,
      mint3.data.uploadUrl,
      multipartBody("lunch.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(res3.status).toBe(403);
    expect(app.storage.objects.size).toBe(0);

    // 4. Member suspended between mint and upload.
    const restore = await app.request("PUT", `/api/team-members/${restricted.id}`, {
      role: "admin",
      customPermissions: null,
    });
    expect(restore.status).toBe(200);
    const exp4 = await createExpense(app, {
      vendor: "Dinner",
      amount: 75,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint4 = await callUploadTool(app, restricted.token, { expenseSourceId: exp4 });
    expect(mint4.isError).toBe(false);
    const suspend = await app.request("PUT", `/api/team-members/${restricted.id}`, {
      status: "Suspended",
    });
    expect(suspend.status).toBe(200);

    const res4 = await uploadToLink(
      app,
      mint4.data.uploadUrl,
      multipartBody("dinner.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(res4.status).toBe(403);
    expect(res4.json.error).toMatch(/suspended/i);
    expect(app.storage.objects.size).toBe(0);
  });

  it("counts invalid upload tokens toward the per-IP failed-request limit", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);
    const validMint = await callUploadTool(app, token, { expenseSourceId });
    expect(validMint.isError).toBe(false);

    const ipHeaders = { "CF-Connecting-IP": "198.51.100.42" };
    for (let i = 0; i < API_FAILED_AUTH_LIMIT; i++) {
      const res = await uploadToLink(
        app,
        `https://books.example.com/api/mcp/uploads/invalid-token-attempt-${i}-padding-1234`,
        undefined,
        ipHeaders,
      );
      expect(res.status).toBe(404);
    }

    const limited = await uploadToLink(
      app,
      "https://books.example.com/api/mcp/uploads/invalid-token-attempt-over-limit-1234",
      undefined,
      ipHeaders,
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // A legitimate valid token from that IP still succeeds (only failed attempts are blocked).
    const validUpload = await uploadToLink(
      app,
      validMint.data.uploadUrl,
      multipartBody("valid.pdf", PDF_BYTES, "application/pdf"),
      ipHeaders,
    );
    expect(validUpload.status).toBe(201);
  });

  it("scrubs upload tokens from error URLs", () => {
    expect(scrubUrl("https://books.example.com/api/mcp/uploads/secretTokenValue123456")).toBe(
      "https://books.example.com/api/mcp/uploads/:id",
    );
    expect(
      scrubUrl("https://books.example.com/api/mcp/biz_0123456789/uploads/secretTokenValue123456"),
    ).toBe("https://books.example.com/api/mcp/biz_0123456789/uploads/:id");
  });
});

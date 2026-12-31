/**
 * End-to-end tests for MCP expense receipt upload links (`create_expense_receipt_upload` and
 * `POST /api/mcp[/<businessId>]/uploads/<token>`).
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { MAX_UPLOAD_BYTES } from "../file-storage";
import { INVALID_UPLOAD_TOKEN_ERROR } from "../ops/domain-files";
import {
  API_FAILED_AUTH_LIMIT,
  MCP_UPLOAD_CLAIM_TTL_MS,
  MCP_UPLOAD_TOKEN_TTL_MS,
  purgeExpiredAuthRows,
} from "../services/auth-store";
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

function trackedBodyStream() {
  let read = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        read = true;
        controller.enqueue(PDF_BYTES);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    wasRead: () => read,
  };
}

async function setupRestrictedAdmin(app: TestApp) {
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
  return { clientA, clientB, restricted };
}

async function uploadMultipartStreamWithHook(
  app: TestApp,
  uploadUrl: string,
  filename: string,
  bytes: Uint8Array,
  mediaType: string,
  onBetweenClaimAndBody: () => void,
) {
  const form = multipartBody(filename, bytes, mediaType);
  const encoded = new Response(form);
  const contentType = encoded.headers.get("content-type")!;
  const raw = new Uint8Array(await encoded.arrayBuffer());
  let hooked = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (!hooked) {
          hooked = true;
          onBetweenClaimAndBody();
        }
        controller.enqueue(raw);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const res = await app.app.request(uploadUrl, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: stream,
    // @ts-expect-error Node/undici requires duplex for ReadableStream request bodies.
    duplex: "half",
  });
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, json, headers: res.headers };
}

async function uploadStreamToLink(
  app: TestApp,
  uploadUrl: string,
  headers: Record<string, string> = {},
) {
  const tracked = trackedBodyStream();
  const res = await app.app.request(uploadUrl, {
    method: "POST",
    headers,
    body: tracked.stream,
    // @ts-expect-error Node/undici requires duplex for ReadableStream request bodies.
    duplex: "half",
  });
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, json, headers: res.headers, bodyRead: tracked.wasRead() };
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

  it("rejects unauthenticated, expired, used, and wrong-business requests without reading the body stream", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    // Invalid token with oversized declared Content-Length and JSON content type still gets 404
    // (never 413/415/400) and never pulls from the body stream.
    const bad = await uploadStreamToLink(
      app,
      "https://books.example.com/api/mcp/uploads/bad-token-padding-1234567890",
      {
        "Content-Type": "application/json",
        "Content-Length": String(MAX_UPLOAD_BYTES * 2),
      },
    );
    expect(bad.status).toBe(404);
    expect(bad.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
    expect(bad.bodyRead).toBe(false);

    // Overlong token string also gets 404 (not Zod 400) without reading the body.
    const overlong = await uploadStreamToLink(
      app,
      `https://books.example.com/api/mcp/uploads/${"x".repeat(400)}`,
      { "Content-Type": "multipart/form-data; boundary=---test" },
    );
    expect(overlong.status).toBe(404);
    expect(overlong.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
    expect(overlong.bodyRead).toBe(false);

    // Unknown business ID on the per-business path does not read the body.
    const badBiz = await uploadStreamToLink(
      app,
      "https://books.example.com/api/mcp/biz_deadbeef00/uploads/bad-token-padding-1234567890",
      { "Content-Type": "multipart/form-data; boundary=---test" },
    );
    expect(badBiz.status).toBe(404);
    expect(badBiz.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
    expect(badBiz.bodyRead).toBe(false);

    // Used token does not read the body.
    const mintedUsed = await callUploadTool(app, token, { expenseSourceId });
    expect(mintedUsed.isError).toBe(false);
    const first = await uploadToLink(
      app,
      mintedUsed.data.uploadUrl,
      multipartBody("first.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(first.status).toBe(201);

    const replay = await uploadStreamToLink(app, mintedUsed.data.uploadUrl, {
      "Content-Type": "multipart/form-data; boundary=---test",
    });
    expect(replay.status).toBe(404);
    expect(replay.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
    expect(replay.bodyRead).toBe(false);

    // Expired token does not read the body.
    const mintedExpired = await callUploadTool(app, token, { expenseSourceId, replace: true });
    expect(mintedExpired.isError).toBe(false);
    vi.advanceTimersByTime(MCP_UPLOAD_TOKEN_TTL_MS + 1000);

    const expired = await uploadStreamToLink(app, mintedExpired.data.uploadUrl, {
      "Content-Type": "multipart/form-data; boundary=---test",
    });
    expect(expired.status).toBe(404);
    expect(expired.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
    expect(expired.bodyRead).toBe(false);
  });

  it("retains an unexpired pending claim across routine auth cleanup and purges it once completed", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);
    const minted = await callUploadTool(app, token, { expenseSourceId });
    expect(minted.isError).toBe(false);

    let pendingRowsAfterPurge = -1;
    const res = await uploadMultipartStreamWithHook(
      app,
      minted.data.uploadUrl,
      "receipt.pdf",
      PDF_BYTES,
      "application/pdf",
      () => {
        // Routine cleanup runs while the upload is claimed and its multipart body is streaming.
        purgeExpiredAuthRows(app.sqlite);
        const row = app.sqlite
          .prepare("SELECT COUNT(*) AS n FROM mcp_upload_tokens WHERE claim_hash IS NOT NULL")
          .get() as { n: number };
        pendingRowsAfterPurge = row.n;
      },
    );

    expect(pendingRowsAfterPurge).toBe(1);
    expect(res.status).toBe(201);
    expect(app.storage.objects.size).toBe(1);

    // Once completed (claim_hash cleared), routine cleanup removes the finished row.
    purgeExpiredAuthRows(app.sqlite);
    expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_upload_tokens").get()).toEqual({
      n: 0,
    });
  });

  it("rejects an upload when the internal claim expires between authentication and completion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-10T12:00:00.000Z"));

    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);
    const minted = await callUploadTool(app, token, { expenseSourceId });
    expect(minted.isError).toBe(false);

    const res = await uploadMultipartStreamWithHook(
      app,
      minted.data.uploadUrl,
      "slow.pdf",
      PDF_BYTES,
      "application/pdf",
      () => {
        vi.advanceTimersByTime(MCP_UPLOAD_CLAIM_TTL_MS + 1000);
      },
    );

    expect(res.status).toBe(404);
    expect(res.json.error).toBe(INVALID_UPLOAD_TOKEN_ERROR);
    expect(app.storage.objects.size).toBe(0);
    expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 0 });

    // Routine cleanup removes the expired pending claim.
    purgeExpiredAuthRows(app.sqlite);
    expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM mcp_upload_tokens").get()).toEqual({
      n: 0,
    });
  });

  it("clears the pending claim when multipart parsing fails after claiming", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    const minted = await callUploadTool(app, token, { expenseSourceId });
    expect(minted.isError).toBe(false);

    // Malformed multipart payload triggers 400 after the token is claimed.
    const malformed = await uploadToLink(app, minted.data.uploadUrl, "not-valid-multipart-body", {
      "Content-Type": "multipart/form-data; boundary=---missing",
    });
    expect(malformed.status).toBe(400);

    // Token stays marked used, while its pending claim fields are immediately cleared.
    const row = app.sqlite
      .prepare("SELECT used_at, claim_hash, claim_expires_at FROM mcp_upload_tokens")
      .get() as {
      used_at: string | null;
      claim_hash: string | null;
      claim_expires_at: string | null;
    };
    expect(row.used_at).not.toBeNull();
    expect(row.claim_hash).toBeNull();
    expect(row.claim_expires_at).toBeNull();
  });

  it("requires multipart/form-data on MCP upload links while leaving /api/files/upload JSON base64 intact", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    const minted = await callUploadTool(app, token, { expenseSourceId });
    expect(minted.isError).toBe(false);

    // JSON/base64 payload is refused with 415 without reading the body stream.
    const jsonAttempt = await uploadStreamToLink(app, minted.data.uploadUrl, {
      "Content-Type": "application/json",
    });
    expect(jsonAttempt.status).toBe(415);
    expect(jsonAttempt.json.error).toMatch(/multipart\/form-data/i);
    expect(jsonAttempt.bodyRead).toBe(false);
    expect(app.storage.objects.size).toBe(0);

    // The single-use token was consumed by the authenticated attempt; replaying it gets 404.
    const replayAfter415 = await uploadToLink(
      app,
      minted.data.uploadUrl,
      multipartBody("retry.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(replayAfter415.status).toBe(404);

    // Existing /api/files/upload continues to accept JSON base64 uploads unchanged.
    const legacy = await app.request("POST", "/api/files/upload", {
      filename: "legacy.pdf",
      base64: Buffer.from(PDF_BYTES).toString("base64"),
      entityType: "expense",
      entitySourceId: expenseSourceId,
      relation: "receipt",
    });
    expect(legacy.status).toBe(201);
  });

  it("keeps the previous receipt intact and cleans up the new upload if replacement linking fails in SQLite", async () => {
    const app = await setupOwner();
    const token = await createPat(app, { name: "Owner MCP" });
    const expenseSourceId = await createExpense(app);

    // Attach initial receipt (PDF).
    const firstMint = await callUploadTool(app, token, { expenseSourceId });
    expect(firstMint.isError).toBe(false);
    const firstUpload = await uploadToLink(
      app,
      firstMint.data.uploadUrl,
      multipartBody("original.pdf", PDF_BYTES, "application/pdf"),
    );
    expect(firstUpload.status).toBe(201);
    const originalFileId = String(firstUpload.json.data.sourceId);

    // Mint a replacement upload link, then simulate a DB failure after detachExpenseReceipts runs.
    const replaceMint = await callUploadTool(app, token, { expenseSourceId, replace: true });
    expect(replaceMint.isError).toBe(false);

    app.sqlite
      .prepare(
        `CREATE TEMP TRIGGER fail_next_expense_attachment
         BEFORE INSERT ON expense_attachments
         BEGIN
           SELECT RAISE(ABORT, 'simulated attachment insert failure');
         END`,
      )
      .run();
    try {
      const failedReplace = await uploadToLink(
        app,
        replaceMint.data.uploadUrl,
        multipartBody("replacement.png", PNG_BYTES, "image/png"),
      );
      expect(failedReplace.status).toBe(500);
    } finally {
      app.sqlite.prepare("DROP TRIGGER IF EXISTS temp.fail_next_expense_attachment").run();
    }

    // Previous receipt is still linked and downloadable; failed replacement was cleaned up.
    const expenseRes = await app.request("GET", `/api/expenses/${expenseSourceId}`);
    expect(expenseRes.status).toBe(200);
    expect(expenseRes.json.data.expense.has_receipt).toBe(1);
    expect(expenseRes.json.data.attachments).toHaveLength(1);
    expect(expenseRes.json.data.attachments[0].file_source_id).toBe(originalFileId);
    expect(app.storage.objects.size).toBe(1);
    expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 1 });

    const contentRes = await app.app.request(
      `https://books.example.com/api/files/${encodeURIComponent(expenseSourceId)}/content`,
      { headers: { Cookie: app.getCookie() } },
    );
    expect(contentRes.status).toBe(200);
    expect(new Uint8Array(await contentRes.arrayBuffer())).toEqual(PDF_BYTES);
  });

  it("rejects upload without reading the body when expense is reassigned to an out-of-scope client before upload", async () => {
    const app = await setupOwner();
    const { clientA, clientB, restricted } = await setupRestrictedAdmin(app);

    const exp = await createExpense(app, {
      vendor: "Hotel",
      amount: 120,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint = await callUploadTool(app, restricted.token, { expenseSourceId: exp });
    expect(mint.isError).toBe(false);
    const reassign = await app.request("PUT", `/api/expenses/${exp}`, {
      clientSourceId: clientB,
    });
    expect(reassign.status).toBe(200);

    const res = await uploadStreamToLink(app, mint.data.uploadUrl, {
      "Content-Type": "multipart/form-data; boundary=---test",
    });
    expect(res.status).toBe(404);
    expect(res.bodyRead).toBe(false);
    expect(app.storage.objects.size).toBe(0);
  });

  it("cleans up stored file when expense is reassigned to an out-of-scope client mid-flight", async () => {
    const app = await setupOwner();
    const { clientA, clientB, restricted } = await setupRestrictedAdmin(app);

    const exp = await createExpense(app, {
      vendor: "Flight",
      amount: 340,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint = await callUploadTool(app, restricted.token, { expenseSourceId: exp });
    expect(mint.isError).toBe(false);
    const pause = createStoragePause(app);
    try {
      const uploadPromise = uploadToLink(
        app,
        mint.data.uploadUrl,
        multipartBody("flight.pdf", PDF_BYTES, "application/pdf"),
      );
      await pause.putStarted;
      const reassign = await app.request("PUT", `/api/expenses/${exp}`, {
        clientSourceId: clientB,
      });
      expect(reassign.status).toBe(200);
      pause.releasePut();

      const res = await uploadPromise;
      expect(res.status).toBe(404);
      expect(app.storage.objects.size).toBe(0);
      expect(app.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get()).toEqual({ n: 0 });
    } finally {
      pause.restore();
    }
  });

  it("rejects upload without reading the body when member loses Expenses permission between link creation and upload", async () => {
    const app = await setupOwner();
    const { clientA, restricted } = await setupRestrictedAdmin(app);

    const exp = await createExpense(app, {
      vendor: "Lunch",
      amount: 35,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint = await callUploadTool(app, restricted.token, { expenseSourceId: exp });
    expect(mint.isError).toBe(false);
    const demote = await app.request("PUT", `/api/team-members/${restricted.id}`, {
      role: "manager",
      customPermissions: { modules: { expenses: false } },
    });
    expect(demote.status).toBe(200);

    const res = await uploadStreamToLink(app, mint.data.uploadUrl, {
      "Content-Type": "multipart/form-data; boundary=---test",
    });
    expect(res.status).toBe(403);
    expect(res.bodyRead).toBe(false);
    expect(app.storage.objects.size).toBe(0);
  });

  it("rejects upload without reading the body when member is suspended between link creation and upload", async () => {
    const app = await setupOwner();
    const { clientA, restricted } = await setupRestrictedAdmin(app);

    const exp = await createExpense(app, {
      vendor: "Dinner",
      amount: 75,
      date: "2026-04-04",
      clientSourceId: clientA,
    });
    const mint = await callUploadTool(app, restricted.token, { expenseSourceId: exp });
    expect(mint.isError).toBe(false);
    const suspend = await app.request("PUT", `/api/team-members/${restricted.id}`, {
      status: "Suspended",
    });
    expect(suspend.status).toBe(200);

    const res = await uploadStreamToLink(app, mint.data.uploadUrl, {
      "Content-Type": "multipart/form-data; boundary=---test",
    });
    expect(res.status).toBe(403);
    expect(res.json.error).toMatch(/suspended/i);
    expect(res.bodyRead).toBe(false);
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

    const limited = await uploadStreamToLink(
      app,
      "https://books.example.com/api/mcp/uploads/invalid-token-attempt-over-limit-1234",
      {
        ...ipHeaders,
        "Content-Type": "multipart/form-data; boundary=---test",
      },
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(limited.bodyRead).toBe(false);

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

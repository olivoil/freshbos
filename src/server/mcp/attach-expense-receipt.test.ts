/**
 * MCP tool attach_expense_receipt: attaches a receipt file to an expense through the same
 * checks and storage as POST /api/files/upload. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createTeamMemberRecord } from "../services/auth-service";
import { JSON_BODY_LIMIT, UPLOAD_BODY_LIMIT } from "../rpc";
import { MCP_UNAUTHENTICATED_LIMIT } from "../ops/execute";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

async function setupOwner(envOverrides?: Parameters<typeof createTestApp>[0]) {
  const app = createTestApp(envOverrides);
  apps.push(app);
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status).toBe(200);
  return app;
}

async function mcpPost(
  app: App,
  body: unknown,
  token?: string,
  path = "/api/mcp",
  extraHeaders: Record<string, string> = {},
) {
  return app.request("POST", path, body, {
    Cookie: "",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extraHeaders,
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
  return Buffer.from(bytes).toString("base64");
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function call(
  app: App,
  token: string,
  name: string,
  args: Record<string, unknown>,
  path = "/api/mcp",
) {
  return mcpPost(
    app,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    token,
    path,
  );
}

async function createExpense(
  app: App,
  token: string,
  extra: Record<string, unknown> = {},
  path = "/api/mcp",
) {
  const res = await call(
    app,
    token,
    "create_expense",
    {
      vendor: "Paper Supply Co.",
      amount: 18.25,
      date: "2026-04-02",
      currencyCode: "USD",
      notes: "Printer paper",
      ...extra,
    },
    path,
  );
  expect(res.json.result.isError).toBeUndefined();
  return JSON.parse(res.json.result.content[0].text).data.sourceId as string;
}

async function inviteAndMintToken(
  app: App,
  ownerCookie: string,
  input: Record<string, unknown>,
): Promise<{ token: string; memberId: string }> {
  app.setCookie(ownerCookie);
  const invited = await app.request("POST", "/api/team-members", input);
  expect(invited.status).toBe(201);
  const memberId = String(invited.json.data.sourceId);
  const inviteToken = new URL(invited.json.inviteUrl).searchParams.get("reset")!;
  app.setCookie("");
  const accepted = await app.request("POST", "/api/auth/reset-password", {
    token: inviteToken,
    password: "MemberPassword123!",
  });
  expect(accepted.status).toBe(200);
  const tokenRes = await app.request("POST", "/api/auth/tokens", { name: "Member MCP" });
  expect(tokenRes.status).toBe(201);
  app.setCookie(ownerCookie);
  return { token: tokenRes.json.token as string, memberId };
}

function receipts(app: App, expenseSourceId: string) {
  return app.sqlite
    .prepare(
      "SELECT f.source_id AS sourceId, f.original_filename AS filename, f.media_type AS mediaType FROM expense_attachments ea JOIN files f ON f.source_id = ea.file_source_id WHERE ea.expense_source_id = ?",
    )
    .all(expenseSourceId) as Array<{ sourceId: string; filename: string; mediaType: string }>;
}

function hasReceiptFlag(app: App, expenseSourceId: string): number {
  const row = app.sqlite
    .prepare("SELECT has_receipt FROM expenses WHERE source_id = ?")
    .get(expenseSourceId) as { has_receipt: number } | undefined;
  return row?.has_receipt ?? 0;
}

describe("MCP attach_expense_receipt", () => {
  it("lists the tool, attaches a receipt without mimeType, sets has_receipt, and stores exact bytes", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;

    const list = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, token);
    const tool = list.json.result.tools.find(
      (item: { name: string }) => item.name === "attach_expense_receipt",
    );
    expect(tool).toBeTruthy();
    expect(tool.inputSchema.required).toEqual(["expenseSourceId", "filename", "content"]);
    expect(tool.inputSchema.properties.mimeType).toBeTruthy();
    expect(tool.description).toMatch(/replace: true/);

    const expenseId = await createExpense(app, token);
    expect(hasReceiptFlag(app, expenseId)).toBe(0);

    const bytes = pdf("first");
    const attached = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      content: b64(bytes),
    });
    expect(attached.status).toBe(200);
    expect(attached.json.result.isError).toBeUndefined();
    const payload = JSON.parse(attached.json.result.content[0].text);
    expect(payload.ok).toBe(true);
    expect(payload.data).toEqual({
      sourceId: expect.any(String),
      originalFilename: "receipt.pdf",
      mediaType: "application/pdf",
      byteLength: bytes.byteLength,
    });
    expect(hasReceiptFlag(app, expenseId)).toBe(1);
    expect(receipts(app, expenseId)).toEqual([
      { sourceId: payload.data.sourceId, filename: "receipt.pdf", mediaType: "application/pdf" },
    ]);

    // Verify stored bytes come back intact from GET /api/files/:id/content.
    const downloaded = await app.app.request(
      `https://books.example.com/api/files/${encodeURIComponent(payload.data.sourceId)}/content`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes);
  });

  it("accepts data: URIs (including uppercase) and URL-safe base64 with whitespace", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const pngBytes = png();
    const dataUri = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "scan.png",
      content: `DATA:IMAGE/PNG;CHARSET=UTF-8;BASE64,${b64(pngBytes)}`,
    });
    expect(dataUri.json.result.isError).toBeUndefined();
    const first = JSON.parse(dataUri.json.result.content[0].text).data;
    expect(first.mediaType).toBe("image/png");

    // URL-safe base64 with line breaks and bytes that produce '-' and '_'.
    const pdfBytes = pdf("url-safe");
    pdfBytes[pdfBytes.length - 3] = 0xfb;
    pdfBytes[pdfBytes.length - 2] = 0xff;
    pdfBytes[pdfBytes.length - 1] = 0xfe;
    const encoded = b64url(pdfBytes).replaceAll(/(.{16})/g, "$1\n");
    const replaced = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "scan.pdf",
      content: encoded,
      replace: true,
    });
    expect(replaced.json.result.isError).toBeUndefined();
    const second = JSON.parse(replaced.json.result.content[0].text).data;
    const downloaded = await app.app.request(
      `https://books.example.com/api/files/${encodeURIComponent(second.sourceId)}/content`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(pdfBytes);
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

  it("closes the replace: false race when two uploads overlap in storage.put and cleans up the loser", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    // Pause both storage.put calls until both are in flight, simulating concurrent DO I/O.
    const origPut = app.storage.put.bind(app.storage);
    const waiters: Array<() => void> = [];
    app.storage.put = async (key, bytes, contentType) => {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        if (waiters.length === 2) {
          // Let the first call finish before the second resumes.
          waiters[0]!();
        }
      });
      await origPut(key, bytes, contentType);
      if (waiters.length === 2) {
        const second = waiters.pop()!;
        queueMicrotask(second);
      }
    };

    const [first, second] = await Promise.all([
      call(app, token, "attach_expense_receipt", {
        expenseSourceId: expenseId,
        filename: "winner.pdf",
        content: b64(pdf("winner")),
      }),
      call(app, token, "attach_expense_receipt", {
        expenseSourceId: expenseId,
        filename: "loser.png",
        content: b64(png()),
      }),
    ]);

    const ok = [first, second].filter((r) => !r.json.result.isError);
    const err = [first, second].filter((r) => r.json.result.isError);
    expect(ok).toHaveLength(1);
    expect(err).toHaveLength(1);
    expect(err[0]!.json.result.content[0].text).toMatch(/already has a receipt/);

    const winner = JSON.parse(ok[0]!.json.result.content[0].text).data;
    expect(receipts(app, expenseId)).toEqual([
      { sourceId: winner.sourceId, filename: winner.originalFilename, mediaType: winner.mediaType },
    ]);
    // The losing upload's DB row and stored blob were cleaned up.
    const fileRows = app.sqlite.prepare("SELECT source_id FROM files").all();
    expect(fileRows).toHaveLength(1);
    expect(app.storage.objects.size).toBe(1);
  });

  it("rejects a disallowed type, a file over 10 MB, invalid base64, non-boolean replace, and a missing expense", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const badType = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "notes.txt",
      content: b64(new TextEncoder().encode("not a receipt")),
    });
    expect(badType.json.result.isError).toBe(true);
    expect(badType.json.result.content[0].text).toMatch(/PDF|PNG|type/i);

    const tooBig = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "huge.pdf",
      content: b64(pdf("huge", 10 * 1024 * 1024 + 1)),
    });
    expect(tooBig.status).toBe(200);
    expect(tooBig.json.result.isError).toBe(true);
    expect(tooBig.json.result.content[0].text).toMatch(/too large/i);

    const bad64 = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      content: "%%%not-base64%%%",
    });
    expect(bad64.json.result.isError).toBe(true);
    expect(bad64.json.result.content[0].text).toMatch(/valid base64/i);

    const badReplace = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      content: b64(pdf("bad-replace")),
      replace: "true",
    });
    expect(badReplace.json.result.isError).toBe(true);
    expect(badReplace.json.result.content[0].text).toContain("replace must be a boolean");
    expect(badReplace.json.result.content[0].text).not.toMatch(/Internal server error/i);

    const missing = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: "missing-expense",
      filename: "receipt.pdf",
      content: b64(pdf("missing")),
    });
    expect(missing.json.result.isError).toBe(true);
    expect(missing.json.result.content[0].text).toMatch(/expense not found/);
    expect(receipts(app, expenseId)).toEqual([]);
  });

  it("accepts a receipt larger than 1 MiB for an authenticated token and returns 413 over UPLOAD_BODY_LIMIT", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);
    const size = 2 * 1024 * 1024;
    const attached = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "scan.pdf",
      content: b64(pdf("scan", size)),
    });
    expect(attached.status).toBe(200);
    expect(attached.json.result.isError).toBeUndefined();
    const payload = JSON.parse(attached.json.result.content[0].text);
    expect(payload.data.byteLength).toBe(size);

    // Over UPLOAD_BODY_LIMIT returns HTTP 413.
    const overLimit = await app.app.request("https://books.example.com/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Content-Length": String(UPLOAD_BODY_LIMIT + 1),
      },
      body: "{}",
    });
    expect(overLimit.status).toBe(413);
  });

  it("does not buffer large bodies before auth, respects failed-bearer rate limit, and blocks demo mode", async () => {
    const app = await setupOwner();

    // 1. No credentials at all: rejected with 401 + WWW-Authenticate without reading body.
    let pulled = false;
    const unreadStream = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const unauth = await app.app.request("https://books.example.com/api/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: unreadStream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("Bearer");
    expect(pulled).toBe(false);

    // 2. Bad bearer token with Content-Length > 1 MiB: rejected without reading body, counts toward IP limit.
    let badPulled = false;
    const badStream = new ReadableStream<Uint8Array>(
      {
        pull() {
          badPulled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const badDeclared = await app.app.request("https://books.example.com/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer fbos_not-real",
        "Content-Length": String(JSON_BODY_LIMIT + 1024),
        "cf-connecting-ip": "198.51.100.44",
      },
      body: badStream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(badDeclared.status).toBe(401);
    expect(badPulled).toBe(false);

    // 3. Bad bearer token with chunked body (no Content-Length) > 1 MiB: cancels stream once it crosses 1 MiB.
    const chunkSize = 256 * 1024;
    let chunksEmitted = 0;
    const chunkedStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (chunksEmitted >= 20) {
            controller.close();
            return;
          }
          chunksEmitted += 1;
          controller.enqueue(new Uint8Array(chunkSize));
        },
      },
      { highWaterMark: 0 },
    );
    const badChunked = await app.app.request("https://books.example.com/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer fbos_not-real",
        "cf-connecting-ip": "198.51.100.44",
      },
      body: chunkedStream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(badChunked.status).toBe(401);
    // Stopped right after crossing 1 MiB (5 x 256 KiB), far short of all 20 chunks (5 MiB).
    expect(chunksEmitted).toBeLessThanOrEqual(6);

    // 4. Exhaust remaining failed-bearer IP limit, then verify a large bad-token request gets 429 + Retry-After without reading body.
    for (let i = 2; i < MCP_UNAUTHENTICATED_LIMIT; i++) {
      const r = await mcpPost(
        app,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        "fbos_not-real",
        "/api/mcp",
        { "cf-connecting-ip": "198.51.100.44" },
      );
      expect(r.status).toBe(401);
    }
    let limitedPulled = false;
    const limited = await app.app.request("https://books.example.com/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer fbos_not-real",
        "Content-Length": String(JSON_BODY_LIMIT + 1024),
        "cf-connecting-ip": "198.51.100.44",
      },
      body: new ReadableStream<Uint8Array>(
        {
          pull() {
            limitedPulled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(limited.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(limitedPulled).toBe(false);

    // 5. Demo mode blocks large MCP requests before reading the body.
    const demoApp = createTestApp({
      demo: { ttlMs: 3_600_000, maxActive: 10, maxPerIpPerDay: 10, turnstile: null },
    });
    apps.push(demoApp);
    const demoOwner = createTeamMemberRecord(
      demoApp.db,
      { email: "demo-owner@example.com", firstName: "Demo", role: "owner" },
      { status: "Active" },
    );
    const demoCookie = demoApp.sessionCookie(demoOwner.userSourceId);
    let demoPulled = false;
    const demoRes = await demoApp.app.request("https://books.example.com/api/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoCookie,
        "Content-Length": String(JSON_BODY_LIMIT + 1024),
      },
      body: new ReadableStream<Uint8Array>(
        {
          pull() {
            demoPulled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(demoRes.status).toBe(403);
    expect(await demoRes.json()).toMatchObject({ ok: false, demo: "off" });
    expect(demoPulled).toBe(false);
  });

  it("enforces read-only tokens, role modules, employee ownership, and Client Access restrictions", async () => {
    const app = await setupOwner();
    const ownerCookie = app.getCookie();
    const { token: ownerToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "Full Access" })
    ).json;
    const ownerExpenseId = await createExpense(app, ownerToken);

    // 1. Read-only token: tool hidden and direct call refused.
    const { token: roToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "RO", readOnly: true })
    ).json;
    const roList = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, roToken);
    const roNames: string[] = roList.json.result.tools.map((tool: { name: string }) => tool.name);
    expect(roNames).not.toContain("attach_expense_receipt");

    const roWrite = await call(app, roToken, "attach_expense_receipt", {
      expenseSourceId: ownerExpenseId,
      filename: "receipt.pdf",
      content: b64(pdf("ro")),
    });
    expect(roWrite.json.result.isError).toBe(true);
    expect(roWrite.json.result.content[0].text).toMatch(/read-only/i);

    // 2. Contractor (no Expenses module): hidden and refused.
    const { token: contractorToken } = await inviteAndMintToken(app, ownerCookie, {
      firstName: "Casey",
      lastName: "Dev",
      email: "casey@example.com",
      role: "contractor",
    });
    const contractorList = await mcpPost(
      app,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      contractorToken,
    );
    expect(
      contractorList.json.result.tools.map((tool: { name: string }) => tool.name),
    ).not.toContain("attach_expense_receipt");
    const denied = await call(app, contractorToken, "attach_expense_receipt", {
      expenseSourceId: ownerExpenseId,
      filename: "receipt.pdf",
      content: b64(pdf("contractor")),
    });
    expect(denied.json.result.isError).toBe(true);
    expect(receipts(app, ownerExpenseId)).toEqual([]);

    // 3. Invoices-only custom role (invoices write enabled, expenses disabled): hidden and refused with Expenses denial.
    const { token: invoicesOnlyToken } = await inviteAndMintToken(app, ownerCookie, {
      firstName: "Riley",
      lastName: "Billing",
      email: "riley@example.com",
      role: "manager",
      customPermissions: { modules: { expenses: false } },
    });
    const invList = await mcpPost(
      app,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      invoicesOnlyToken,
    );
    expect(invList.json.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "attach_expense_receipt",
    );
    const invDenied = await call(app, invoicesOnlyToken, "attach_expense_receipt", {
      expenseSourceId: ownerExpenseId,
      filename: "receipt.pdf",
      content: b64(pdf("invoices-only")),
    });
    expect(invDenied.json.result.isError).toBe(true);
    expect(invDenied.json.result.content[0].text).toMatch(/Expenses/i);

    // 4. Employee: can attach to their own expense, cannot attach to the owner's expense.
    const { token: employeeToken } = await inviteAndMintToken(app, ownerCookie, {
      firstName: "Sam",
      lastName: "Staff",
      email: "sam@example.com",
      role: "employee",
    });
    const ownExpenseId = await createExpense(app, employeeToken);
    const ownOk = await call(app, employeeToken, "attach_expense_receipt", {
      expenseSourceId: ownExpenseId,
      filename: "own.pdf",
      content: b64(pdf("own")),
    });
    expect(ownOk.json.result.isError).toBeUndefined();
    expect(receipts(app, ownExpenseId)).toHaveLength(1);

    const otherDenied = await call(app, employeeToken, "attach_expense_receipt", {
      expenseSourceId: ownerExpenseId,
      filename: "other.pdf",
      content: b64(pdf("other")),
    });
    expect(otherDenied.json.result.isError).toBe(true);
    expect(otherDenied.json.result.content[0].text).toMatch(/expense not found/);
    expect(receipts(app, ownerExpenseId)).toEqual([]);

    // 5. Client Access restriction: admin limited to Client A cannot attach a receipt to Client B's expense.
    app.setCookie(ownerCookie);
    const clientA = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Acme Visible",
        email: "visible@example.com",
      })
    ).json.data.sourceId as string;
    const clientB = (
      await app.request("POST", "/api/resources/clients", {
        organization: "Globex Hidden",
        email: "hidden@example.com",
      })
    ).json.data.sourceId as string;
    const hiddenExpenseId = await createExpense(app, ownerToken, { clientSourceId: clientB });

    const { token: restrictedAdminToken } = await inviteAndMintToken(app, ownerCookie, {
      firstName: "Alex",
      lastName: "Scoped",
      email: "alex@example.com",
      role: "admin",
      clientAccess: { mode: "specific", clientIds: [clientA] },
    });
    const hiddenDenied = await call(app, restrictedAdminToken, "attach_expense_receipt", {
      expenseSourceId: hiddenExpenseId,
      filename: "hidden.pdf",
      content: b64(pdf("hidden")),
    });
    expect(hiddenDenied.json.result.isError).toBe(true);
    expect(hiddenDenied.json.result.content[0].text).toMatch(/expense not found/);
    expect(receipts(app, hiddenExpenseId)).toEqual([]);
  });

  it("isolates expenses and receipts across businesses on /api/mcp/<businessId>", async () => {
    const biz1 = await setupOwner();
    const { token: token1 } = (
      await biz1.request("POST", "/api/auth/tokens", { name: "Biz 1 MCP" })
    ).json;
    // Create a second expense in Business #1 so its sourceId does not collide with Business #2's first expense.
    await createExpense(biz1, token1);
    const biz1ExpenseId = await createExpense(biz1, token1);

    const biz2 = createSecondBusiness(biz1, "Globex Ltd.");
    apps.push(biz2);
    const setup2 = await biz2.request("POST", "/api/setup", {
      business: { ...TEST_BUSINESS, name: "Globex Ltd." },
      owner: { ...TEST_OWNER, email: "owner2@example.com" },
    });
    expect(setup2.status).toBe(200);
    const { token: token2 } = (
      await biz2.request("POST", "/api/auth/tokens", { name: "Biz 2 MCP" })
    ).json;

    const biz2Path = `/api/mcp/${biz2.businessId}`;
    const biz2ExpenseId = await createExpense(biz2, token2, {}, biz2Path);

    // Business #2 attaches a receipt to its own expense via /api/mcp/<businessId>.
    const ok2 = await call(
      biz2,
      token2,
      "attach_expense_receipt",
      {
        expenseSourceId: biz2ExpenseId,
        filename: "biz2.pdf",
        content: b64(pdf("biz2")),
      },
      biz2Path,
    );
    expect(ok2.status).toBe(200);
    expect(ok2.json.result.isError).toBeUndefined();
    expect(receipts(biz2, biz2ExpenseId)).toHaveLength(1);
    expect(receipts(biz1, biz1ExpenseId)).toEqual([]);

    // Business #2 cannot attach a receipt to Business #1's expense ID.
    const crossBiz = await call(
      biz2,
      token2,
      "attach_expense_receipt",
      {
        expenseSourceId: biz1ExpenseId,
        filename: "cross.pdf",
        content: b64(pdf("cross")),
      },
      biz2Path,
    );
    expect(crossBiz.json.result.isError).toBe(true);
    expect(crossBiz.json.result.content[0].text).toMatch(/expense not found/);
    expect(receipts(biz1, biz1ExpenseId)).toEqual([]);
  });
});

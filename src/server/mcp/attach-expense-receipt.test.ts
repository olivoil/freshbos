/**
 * MCP tool attach_expense_receipt: attaches a receipt file to an expense through the same
 * checks and storage as POST /api/files/upload. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

async function setupOwner() {
  const app = createTestApp();
  apps.push(app);
  const res = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(res.status).toBe(200);
  return app;
}

async function mcpPost(app: App, body: unknown, token?: string, path = "/api/mcp") {
  return app.request("POST", path, body, {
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
): Promise<string> {
  app.setCookie(ownerCookie);
  const invited = await app.request("POST", "/api/team-members", input);
  expect(invited.status).toBe(201);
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
  return tokenRes.json.token as string;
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

    const dataUri = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "scan.png",
      content: `DATA:IMAGE/PNG;CHARSET=UTF-8;BASE64,${b64(png())}`,
    });
    expect(dataUri.json.result.isError).toBeUndefined();
    expect(JSON.parse(dataUri.json.result.content[0].text).data.mediaType).toBe("image/png");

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

    const origPut = app.storage.put.bind(app.storage);
    const waiters: Array<() => void> = [];
    app.storage.put = async (key, bytes, contentType) => {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        if (waiters.length === 2) waiters[0]!();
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
    expect(app.sqlite.prepare("SELECT source_id FROM files").all()).toHaveLength(1);
    expect(app.storage.objects.size).toBe(1);
  });

  it("refuses to attach a receipt to an already soft-deleted expense", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const del = await app.request("DELETE", `/api/expenses/${encodeURIComponent(expenseId)}`);
    expect(del.status).toBe(200);

    const res = await call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "deleted.pdf",
      content: b64(pdf("deleted")),
    });
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toMatch(/expense not found/);
    expect(app.sqlite.prepare("SELECT source_id FROM files").all()).toEqual([]);
    expect(app.sqlite.prepare("SELECT source_id FROM expense_attachments").all()).toEqual([]);
    expect(app.storage.objects.size).toBe(0);
  });

  it("revalidates that the expense is not soft-deleted before linking and cleans up the upload if deleted mid-flight", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const origPut = app.storage.put.bind(app.storage);
    let releasePut!: () => void;
    let putStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    app.storage.put = async (key, bytes, contentType) => {
      putStarted();
      await gate;
      await origPut(key, bytes, contentType);
    };

    const pending = call(app, token, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "in-flight.pdf",
      content: b64(pdf("in-flight")),
    });
    await started;
    // Soft-delete the expense through the real API while storage.put is in flight.
    const del = await app.request("DELETE", `/api/expenses/${encodeURIComponent(expenseId)}`);
    expect(del.status).toBe(200);
    releasePut();

    const res = await pending;
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toMatch(/expense not found/);
    expect(app.sqlite.prepare("SELECT source_id FROM files").all()).toEqual([]);
    expect(app.sqlite.prepare("SELECT source_id FROM expense_attachments").all()).toEqual([]);
    expect(app.storage.objects.size).toBe(0);
  });

  it("revalidates write scope before linking and cleans up if the expense moves to an out-of-scope client mid-flight", async () => {
    const app = await setupOwner();
    const ownerCookie = app.getCookie();
    const { token: ownerToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "Full Access" })
    ).json;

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
    const expenseId = await createExpense(app, ownerToken, { clientSourceId: clientA });

    const restrictedAdminToken = await inviteAndMintToken(app, ownerCookie, {
      firstName: "Alex",
      lastName: "Scoped",
      email: "alex@example.com",
      role: "admin",
      clientAccess: { mode: "specific", clientIds: [clientA] },
    });

    const origPut = app.storage.put.bind(app.storage);
    let releasePut!: () => void;
    let putStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      putStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    app.storage.put = async (key, bytes, contentType) => {
      putStarted();
      await gate;
      await origPut(key, bytes, contentType);
    };

    const pending = call(app, restrictedAdminToken, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "reassigned.pdf",
      content: b64(pdf("reassigned")),
    });
    await started;
    // Owner reassigns the expense to Client B (out of scope for the admin) mid-upload.
    app.setCookie(ownerCookie);
    const moved = await app.request("PUT", `/api/expenses/${encodeURIComponent(expenseId)}`, {
      clientSourceId: clientB,
    });
    expect(moved.status).toBe(200);
    releasePut();

    const res = await pending;
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toMatch(/expense not found/);
    expect(app.sqlite.prepare("SELECT source_id FROM files").all()).toEqual([]);
    expect(app.sqlite.prepare("SELECT source_id FROM expense_attachments").all()).toEqual([]);
    expect(app.storage.objects.size).toBe(0);
  });

  it.each([
    [
      "a disallowed file type",
      (expenseId: string) => ({
        expenseSourceId: expenseId,
        filename: "notes.txt",
        content: b64(new TextEncoder().encode("not a receipt")),
      }),
      /PDF|PNG|type/i,
    ],
    [
      "a file over 10 MB",
      (expenseId: string) => ({
        expenseSourceId: expenseId,
        filename: "huge.pdf",
        content: b64(pdf("huge", 10 * 1024 * 1024 + 1)),
      }),
      /too large/i,
    ],
    [
      "invalid base64 content",
      (expenseId: string) => ({
        expenseSourceId: expenseId,
        filename: "receipt.pdf",
        content: "%%%not-base64%%%",
      }),
      /valid base64/i,
    ],
    [
      "a non-boolean replace flag",
      (expenseId: string) => ({
        expenseSourceId: expenseId,
        filename: "receipt.pdf",
        content: b64(pdf("bad-replace")),
        replace: "true",
      }),
      /replace must be a boolean/,
    ],
    [
      "a missing expense",
      () => ({
        expenseSourceId: "missing-expense",
        filename: "receipt.pdf",
        content: b64(pdf("missing")),
      }),
      /expense not found/,
    ],
  ])("rejects %s", async (_label, buildArgs, expectedError) => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const res = await call(app, token, "attach_expense_receipt", buildArgs(expenseId));
    expect(res.status).toBe(200);
    expect(res.json.result.isError).toBe(true);
    expect(res.json.result.content[0].text).toMatch(expectedError);
    expect(res.json.result.content[0].text).not.toMatch(/Internal server error/i);
    expect(receipts(app, expenseId)).toEqual([]);
  });

  it("accepts a receipt larger than the 1 MiB JSON default via PAT", async () => {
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
    expect(JSON.parse(attached.json.result.content[0].text).data.byteLength).toBe(size);
  });

  it("refuses read-only tokens and hides the tool from tools/list", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, token);

    const { token: roToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "RO", readOnly: true })
    ).json;
    const roList = await mcpPost(app, { jsonrpc: "2.0", id: 1, method: "tools/list" }, roToken);
    expect(roList.json.result.tools.map((tool: { name: string }) => tool.name)).not.toContain(
      "attach_expense_receipt",
    );

    const roWrite = await call(app, roToken, "attach_expense_receipt", {
      expenseSourceId: expenseId,
      filename: "receipt.pdf",
      content: b64(pdf("ro")),
    });
    expect(roWrite.json.result.isError).toBe(true);
    expect(roWrite.json.result.content[0].text).toMatch(/read-only/i);
  });

  it("hides and refuses the tool for contractors and invoices-only roles without Expenses access", async () => {
    const app = await setupOwner();
    const ownerCookie = app.getCookie();
    const { token: ownerToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "Full Access" })
    ).json;
    const ownerExpenseId = await createExpense(app, ownerToken);

    const contractorToken = await inviteAndMintToken(app, ownerCookie, {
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

    const invoicesOnlyToken = await inviteAndMintToken(app, ownerCookie, {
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
    expect(receipts(app, ownerExpenseId)).toEqual([]);
  });

  it("enforces employee ownership and Client Access restrictions", async () => {
    const app = await setupOwner();
    const ownerCookie = app.getCookie();
    const { token: ownerToken } = (
      await app.request("POST", "/api/auth/tokens", { name: "Full Access" })
    ).json;
    const ownerExpenseId = await createExpense(app, ownerToken);

    const employeeToken = await inviteAndMintToken(app, ownerCookie, {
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

    const restrictedAdminToken = await inviteAndMintToken(app, ownerCookie, {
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

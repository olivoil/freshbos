import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { bulkExpenseInvoice } from "../../client/pages/expense-bulk-invoice";
import { clearPendingReceiptFlags } from "../../client/pages/documents/unbilled-lines";
import { expenseReceiptFileIdsQuery } from "../repositories/files";
import { createTeamMemberRecord } from "../services/auth-service";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { OpError } from "./types";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  vi.restoreAllMocks();
  configureEmailBinding(null);
  while (apps.length) apps.pop()!.close();
});

const PDF = new TextEncoder().encode("%PDF-1.4\n% Receipt\n%%EOF\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const makePng = (seed: number) =>
  new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed & 0xff, (seed >> 8) & 0xff]);

let ipCounter = 0;
const nextIp = () => `10.97.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;

async function setup() {
  const t = createTestApp();
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();

  const raw = (path: string, init: RequestInit = {}, cookie = t.getCookie()) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", nextIp());
    if (cookie) headers.set("Cookie", cookie);
    return t.app.request(`https://books.example.com${path}`, { ...init, headers });
  };
  const call = async (method: string, path: string, body?: unknown, cookie = t.getCookie()) => {
    const r = await raw(
      path,
      {
        method,
        headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      cookie,
    );
    return { status: r.status, json: (await r.json()) as any };
  };
  const uploadFile = async (
    bytes: Uint8Array,
    filename: string,
    extra: Record<string, string> = {},
    cookie = t.getCookie(),
  ) => {
    const form = new FormData();
    form.append("file", new File([bytes as BlobPart], filename));
    for (const [k, v] of Object.entries(extra)) form.append(k, v);
    const res = await raw("/api/files/upload", { method: "POST", body: form }, cookie);
    expect(res.status).toBe(201);
    return ((await res.json()) as any).data as { sourceId: string; localPath: string };
  };
  const uploadInvoiceAttachment = async (
    invoiceId: string,
    bytes: Uint8Array,
    filename: string,
  ) => {
    const form = new FormData();
    form.append("file", new File([bytes as BlobPart], filename));
    const res = await raw(`/api/invoices/${invoiceId}/attachments`, { method: "POST", body: form });
    expect(res.status).toBe(201);
    return ((await res.json()) as any).data as { fileSourceId: string; filename: string };
  };

  for (const [sourceId, organization] of [
    ["c-acme", "Acme Inc."],
    ["c-globex", "Globex"],
  ]) {
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, currencyCode: "USD", rawJson: {} })
      .run();
  }
  t.db
    .insert(schema.projects)
    .values({
      sourceId: "p-web",
      title: "Website",
      clientSourceId: "c-acme",
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
    })
    .run();

  const createExpense = async (
    body: Record<string, unknown>,
    receipt?: { bytes: Uint8Array; filename: string },
    cookie = t.getCookie(),
  ) => {
    let receiptFileSourceId = body.receiptFileSourceId as string | undefined;
    let file: { sourceId: string; localPath: string } | undefined;
    if (receipt && !receiptFileSourceId) {
      file = await uploadFile(receipt.bytes, receipt.filename, { entityType: "expense" }, cookie);
      receiptFileSourceId = file.sourceId;
    }
    const r = await call(
      "POST",
      "/api/resources/expenses",
      {
        vendor: "Paper Co.",
        date: "2026-12-02",
        amount: "50.00",
        currencyCode: "USD",
        billable: true,
        clientSourceId: "c-acme",
        ...body,
        ...(receiptFileSourceId ? { receiptFileSourceId } : {}),
      },
      cookie,
    );
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return {
      expenseId: String(r.json.data.sourceId),
      fileSourceId: receiptFileSourceId ?? null,
      localPath: file?.localPath ?? null,
    };
  };

  const attachmentsOf = async (invoiceId: string) => {
    const r = await call("GET", `/api/invoices/${invoiceId}/attachments`);
    expect(r.status).toBe(200);
    return r.json.data as Array<{ fileSourceId: string; filename: string; mediaType: string }>;
  };

  return {
    t,
    ownerCookie,
    raw,
    call,
    uploadFile,
    uploadInvoiceAttachment,
    createExpense,
    attachmentsOf,
  };
}

describe("invoice expense receipt attachments", () => {
  it("defaults off in API, copies stored receipts on opt-in, sends in email and portal", async () => {
    const { t, raw, call, createExpense, attachmentsOf } = await setup();
    const eDefaultOff = await createExpense(
      { vendor: "Default Off", amount: "10.00" },
      { bytes: PDF, filename: "default-off.pdf" },
    );
    const e1 = await createExpense(
      { vendor: "Hotel", amount: "120.00" },
      { bytes: PDF, filename: "hotel-receipt.pdf" },
    );
    const e2 = await createExpense(
      { vendor: "Taxi", amount: "35.00" },
      { bytes: PNG, filename: "taxi.png" },
    );

    // Default off in direct API: an expense WITH a stored receipt is NOT auto-attached.
    const plain = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [
        { name: "Default Off", qty: 1, unitCost: 10, expenseSourceId: eDefaultOff.expenseId },
      ],
    });
    expect(plain.status).toBe(201);
    expect(await attachmentsOf(plain.json.data.sourceId)).toEqual([]);

    // Top-level includeExpenseReceipts: true copies e1's receipt; e2 opts out (includeReceipt: false).
    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [
        { name: "Hotel", qty: 1, unitCost: 120, expenseSourceId: e1.expenseId },
        {
          name: "Taxi",
          qty: 1,
          unitCost: 35,
          expenseSourceId: e2.expenseId,
          includeReceipt: false,
        },
      ],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const invId = String(created.json.data.sourceId);

    const list1 = await attachmentsOf(invId);
    expect(list1.map((a) => a.filename)).toEqual(["hotel-receipt.pdf"]);
    // Invoice gets its own independent copy (separate fileSourceId and storage key).
    expect(list1[0].fileSourceId).not.toBe(e1.fileSourceId);

    // Updating to include e2's receipt copies e2 without duplicating e1.
    const updated = await call("PUT", `/api/resources/invoices/${invId}`, {
      includeExpenseReceipts: true,
      lines: [
        { name: "Hotel", qty: 1, unitCost: 120, expenseSourceId: e1.expenseId },
        { name: "Taxi", qty: 1, unitCost: 35, expenseSourceId: e2.expenseId },
      ],
    });
    expect(updated.status).toBe(200);
    const list2 = await attachmentsOf(invId);
    expect(list2.map((a) => a.filename)).toEqual(["hotel-receipt.pdf", "taxi.png"]);

    // Client portal lists and serves the copied receipts.
    const token = (await call("GET", `/api/invoices/${invId}/share-link`)).json.token as string;
    const portal = await call("GET", `/api/public/invoices/${token}`, undefined, "");
    expect(portal.status).toBe(200);
    expect(portal.json.data.attachments.map((a: any) => a.filename)).toEqual([
      "hotel-receipt.pdf",
      "taxi.png",
    ]);
    const dl = await raw(portal.json.data.attachments[0].url, {}, "");
    expect(dl.status).toBe(200);
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PDF);

    // Email sends both receipts; includeAttachments: false remains the final control.
    const sent: Parameters<EmailBinding["send"]>[0][] = [];
    configureEmailBinding({
      send: vi.fn(async (m) => {
        sent.push(m);
        return { messageId: "<m1@example.com>" };
      }),
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    expect(
      (
        await call("POST", `/api/resources/invoices/${invId}/actions/send_by_email`, {
          to: "jane@example.com",
          attachPdf: true,
        })
      ).status,
    ).toBe(200);
    expect(sent[0].attachments?.map((a) => a.filename)).toEqual([
      expect.stringMatching(/^Invoice-.*\.pdf$/),
      "hotel-receipt.pdf",
      "taxi.png",
    ]);
    expect(
      (
        await call("POST", `/api/resources/invoices/${invId}/actions/send_by_email`, {
          to: "jane@example.com",
          attachPdf: true,
          includeAttachments: false,
        })
      ).status,
    ).toBe(200);
    expect(sent[1].attachments?.map((a) => a.filename)).toEqual([
      expect.stringMatching(/^Invoice-.*\.pdf$/),
    ]);

    // Edit-invoice save-then-send on a 0-attachment invoice: includeAttachments: false withholds
    // the newly attached receipt from the email while keeping it on the invoice.
    const editInv = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Retainer", qty: 1, unitCost: 100 }],
    });
    const editInvId = String(editInv.json.data.sourceId);
    const ePending = await createExpense(
      { vendor: "Train", amount: "42.00" },
      { bytes: makePng(99), filename: "train.png" },
    );
    expect(
      (
        await call("PUT", `/api/resources/invoices/${editInvId}`, {
          lines: [
            { name: "Retainer", qty: 1, unitCost: 100 },
            {
              name: "Train",
              qty: 1,
              unitCost: 42,
              expenseSourceId: ePending.expenseId,
              includeReceipt: true,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/api/resources/invoices/${editInvId}/actions/send_by_email`, {
          to: "jane@example.com",
          attachPdf: true,
          includeAttachments: false,
        })
      ).status,
    ).toBe(200);
    expect(sent[2].attachments?.map((a) => a.filename)).toEqual([
      expect.stringMatching(/^Invoice-.*\.pdf$/),
    ]);
    expect(
      (
        await call("POST", `/api/resources/invoices/${editInvId}/actions/send_by_email`, {
          to: "jane@example.com",
          attachPdf: true,
          includeAttachments: true,
        })
      ).status,
    ).toBe(200);
    expect(sent[3].attachments?.map((a) => a.filename)).toEqual([
      expect.stringMatching(/^Invoice-.*\.pdf$/),
      "train.png",
    ]);
  });

  it("skips metadata-only imported receipts and uses indexed lookup", async () => {
    const { t, call, createExpense, attachmentsOf } = await setup();
    const exp = await createExpense({ vendor: "Imported Vendor", amount: "40.00" });
    t.db
      .insert(schema.files)
      .values({
        sourceId: "expense-attachment:meta-1",
        originalFilename: "missing.pdf",
        mediaType: "application/pdf",
        localPath: null,
        storageStatus: "metadata_only",
        rawJson: {},
      })
      .run();
    t.db
      .insert(schema.expenseAttachments)
      .values({
        sourceId: "meta-1",
        expenseSourceId: exp.expenseId,
        fileSourceId: "expense-attachment:meta-1",
        mediaType: "application/pdf",
        rawJson: {},
      })
      .run();
    t.db
      .insert(schema.fileLinks)
      .values({
        fileSourceId: "expense-attachment:meta-1",
        entityType: "expense",
        entitySourceId: exp.expenseId,
        relation: "receipt",
      })
      .run();

    const plan = t.db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN ${expenseReceiptFileIdsQuery(exp.expenseId)}`,
    );
    const details = plan.map((p) => p.detail);
    expect(
      details.some((d) => /SEARCH ea USING INDEX expense_attachments_expense_idx/i.test(d)),
    ).toBe(true);
    expect(details.some((d) => /SEARCH fl USING INDEX file_links_entity_idx/i.test(d))).toBe(true);
    expect(details.some((d) => /SEARCH f USING INDEX sqlite_autoindex_files_1/i.test(d))).toBe(
      true,
    );
    expect(details.some((d) => /SCAN (files|f)\b/i.test(d))).toBe(false);

    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [{ name: "Imported Vendor", qty: 1, unitCost: 40, expenseSourceId: exp.expenseId }],
    });
    expect(created.status).toBe(201);
    expect(await attachmentsOf(created.json.data.sourceId)).toEqual([]);
  });

  it("enforces the 20-attachment cap with rollback and no orphaned storage, and dedupes at cap", async () => {
    const { t, call, uploadFile, uploadInvoiceAttachment, createExpense, attachmentsOf } =
      await setup();
    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Consulting", qty: 1, unitCost: 500 }],
    });
    const invId = String(created.json.data.sourceId);

    for (let i = 0; i < 19; i++) {
      await uploadInvoiceAttachment(invId, makePng(i + 1), `existing-${i}.png`);
    }
    expect(await attachmentsOf(invId)).toHaveLength(19);

    const e1 = await createExpense(
      { vendor: "Exp 1", amount: "10.00" },
      { bytes: makePng(101), filename: "r1.png" },
    );
    const e2 = await createExpense(
      { vendor: "Exp 2", amount: "15.00" },
      { bytes: makePng(102), filename: "r2.png" },
    );
    const sharedFile = await uploadFile(PDF, "shared.pdf", { entityType: "expense" });
    const eSharedA = await createExpense({
      vendor: "Shared A",
      amount: "20.00",
      receiptFileSourceId: sharedFile.sourceId,
    });
    const eSharedB = await createExpense({
      vendor: "Shared B",
      amount: "20.00",
      receiptFileSourceId: sharedFile.sourceId,
    });
    const storageCountBefore = t.storage.objects.size;

    // 19 existing + 2 new receipts -> 400, full rollback, and zero orphaned storage objects.
    const overCap = await call("PUT", `/api/resources/invoices/${invId}`, {
      lines: [
        { name: "Consulting", qty: 1, unitCost: 500 },
        {
          name: "Exp 1",
          qty: 1,
          unitCost: 10,
          expenseSourceId: e1.expenseId,
          includeReceipt: true,
        },
        {
          name: "Exp 2",
          qty: 1,
          unitCost: 15,
          expenseSourceId: e2.expenseId,
          includeReceipt: true,
        },
      ],
    });
    expect(overCap.status).toBe(400);
    expect(overCap.json.error).toMatch(/at most 20 attachments/i);
    expect(overCap.json.error).toMatch(/remove the added expense lines and re-add them/i);
    expect(await attachmentsOf(invId)).toHaveLength(19);
    expect(t.storage.objects.size).toBe(storageCountBefore);
    const invAfterRollback = (await call("GET", `/api/resources/invoices/${invId}`)).json.data;
    expect(invAfterRollback.lines.map((l: any) => l.name)).toEqual(["Consulting"]);
    for (const expId of [e1.expenseId, e2.expenseId]) {
      const row = (await call("GET", `/api/expenses/${expId}`)).json.data.expense;
      expect(Number(row.status)).toBe(1);
      expect(row.invoice_source_id).toBeNull();
    }

    // 19 existing + 2 expenses sharing 1 new receipt -> exact 20, succeeds (1 copy written).
    const exact20 = await call("PUT", `/api/resources/invoices/${invId}`, {
      lines: [
        { name: "Consulting", qty: 1, unitCost: 500 },
        {
          name: "Shared A",
          qty: 1,
          unitCost: 20,
          expenseSourceId: eSharedA.expenseId,
          includeReceipt: true,
        },
        {
          name: "Shared B",
          qty: 1,
          unitCost: 20,
          expenseSourceId: eSharedB.expenseId,
          includeReceipt: true,
        },
      ],
    });
    expect(exact20.status, JSON.stringify(exact20.json)).toBe(200);
    expect(await attachmentsOf(invId)).toHaveLength(20);
    expect(t.storage.objects.size).toBe(storageCountBefore + 1);

    // At 20 attachments, re-requesting a receipt with identical bytes dedupes without failing.
    const eDup = await createExpense({
      vendor: "Shared C",
      amount: "25.00",
      receiptFileSourceId: sharedFile.sourceId,
    });
    const dupAtCap = await call("PUT", `/api/resources/invoices/${invId}`, {
      lines: [
        { name: "Consulting", qty: 1, unitCost: 500 },
        { name: "Shared A", qty: 1, unitCost: 20, expenseSourceId: eSharedA.expenseId },
        { name: "Shared B", qty: 1, unitCost: 20, expenseSourceId: eSharedB.expenseId },
        {
          name: "Shared C",
          qty: 1,
          unitCost: 25,
          expenseSourceId: eDup.expenseId,
          includeReceipt: true,
        },
      ],
    });
    expect(dupAtCap.status, JSON.stringify(dupAtCap.json)).toBe(200);
    expect(await attachmentsOf(invId)).toHaveLength(20);
    expect(t.storage.objects.size).toBe(storageCountBefore + 1);

    // At 20 attachments, adding a genuinely new receipt is rejected with 400.
    const overAt20 = await call("PUT", `/api/resources/invoices/${invId}`, {
      lines: [
        { name: "Consulting", qty: 1, unitCost: 500 },
        {
          name: "Exp 1",
          qty: 1,
          unitCost: 10,
          expenseSourceId: e1.expenseId,
          includeReceipt: true,
        },
      ],
    });
    expect(overAt20.status).toBe(400);
    expect(await attachmentsOf(invId)).toHaveLength(20);
  });

  it("keeps invoice and expense file lifecycles completely isolated and cleans up staged copies on rollback", async () => {
    const { t, raw, call, uploadFile, createExpense, attachmentsOf } = await setup();
    const e1 = await createExpense(
      { vendor: "Parking", amount: "15.00" },
      { bytes: PDF, filename: "parking.pdf" },
    );
    const e2 = await createExpense(
      { vendor: "Coffee", amount: "8.00" },
      { bytes: PNG, filename: "coffee.png" },
    );

    const created = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [
        { name: "Parking", qty: 1, unitCost: 15, expenseSourceId: e1.expenseId },
        { name: "Coffee", qty: 1, unitCost: 8, expenseSourceId: e2.expenseId },
      ],
    });
    expect(created.status).toBe(201);
    const invId = String(created.json.data.sourceId);
    const atts = await attachmentsOf(invId);
    expect(atts.map((a) => a.filename)).toEqual(["parking.pdf", "coffee.png"]);
    const [att1, att2] = atts;
    const copy1Row = t.db
      .select()
      .from(schema.files)
      .where(eq(schema.files.sourceId, att1.fileSourceId))
      .get()!;
    const copy2Row = t.db
      .select()
      .from(schema.files)
      .where(eq(schema.files.sourceId, att2.fileSourceId))
      .get()!;

    // 1. Removing the invoice attachment deletes the copied file + storage object, while keeping
    // the original expense receipt and its storage object intact.
    expect(
      (
        await call(
          "DELETE",
          `/api/invoices/${invId}/attachments/${encodeURIComponent(att1.fileSourceId)}`,
        )
      ).status,
    ).toBe(200);
    expect(
      t.db.select().from(schema.files).where(eq(schema.files.sourceId, att1.fileSourceId)).get(),
    ).toBeUndefined();
    expect(await t.storage.get(copy1Row.localPath!)).toBeNull();
    expect(await t.storage.get(e1.localPath!)).not.toBeNull();
    expect((await call("GET", `/api/expenses/${e1.expenseId}`)).json.data.attachments).toHaveLength(
      1,
    );

    // Editing invoice notes does NOT re-attach the manually removed receipt.
    expect(
      (
        await call("PUT", `/api/resources/invoices/${invId}`, {
          notes: "Updated note",
          lines: [
            { name: "Parking", qty: 1, unitCost: 15, expenseSourceId: e1.expenseId },
            { name: "Coffee", qty: 1, unitCost: 8, expenseSourceId: e2.expenseId },
          ],
        })
      ).status,
    ).toBe(200);
    expect((await attachmentsOf(invId)).map((a) => a.fileSourceId)).toEqual([att2.fileSourceId]);

    // 2. Replacing e2's receipt (and deleting the old receipt file from /api/files) leaves the
    // invoice's copied attachment and its bytes intact.
    const replacementFile = await uploadFile(makePng(77), "coffee-v2.png", {
      entityType: "expense",
    });
    expect(
      (
        await call("PUT", `/api/expenses/${e2.expenseId}`, {
          receiptFileSourceId: replacementFile.sourceId,
        })
      ).status,
    ).toBe(200);
    expect(
      (await call("DELETE", `/api/files/${encodeURIComponent(e2.fileSourceId!)}`)).status,
    ).toBe(200);
    expect(await t.storage.get(copy2Row.localPath!)).not.toBeNull();
    expect(
      (await raw(`/api/invoices/${invId}/attachments/${encodeURIComponent(att2.fileSourceId)}`))
        .status,
    ).toBe(200);

    // 3. Soft-deleting and restoring the invoice keeps the copied attachment intact.
    expect((await call("DELETE", `/api/resources/invoices/${invId}`)).status).toBe(200);
    expect(
      (await call("POST", `/api/resources/invoices/${invId}/actions/restore`, {})).status,
    ).toBe(200);
    expect((await attachmentsOf(invId)).map((a) => a.fileSourceId)).toEqual([att2.fileSourceId]);

    // 4. Removing e2's line and deleting e2 leaves the invoice attachment intact and removable.
    expect(
      (
        await call("PUT", `/api/resources/invoices/${invId}`, {
          lines: [{ name: "Manual", qty: 1, unitCost: 10 }],
        })
      ).status,
    ).toBe(200);
    expect((await call("DELETE", `/api/resources/expenses/${e2.expenseId}`)).status).toBe(200);
    expect((await attachmentsOf(invId)).map((a) => a.fileSourceId)).toEqual([att2.fileSourceId]);

    // 5. Transaction failure (e.g. billing an expense that belongs to another client) cleans up
    // staged storage copies so no orphaned R2 objects remain.
    const otherClientExp = await createExpense(
      { vendor: "Globex Exp", amount: "20.00", clientSourceId: "c-globex" },
      { bytes: makePng(88), filename: "globex.png" },
    );
    const objectsBeforeFail = t.storage.objects.size;
    const failedCreate = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [
        { name: "Globex Exp", qty: 1, unitCost: 20, expenseSourceId: otherClientExp.expenseId },
      ],
    });
    expect(failedCreate.status).toBe(400);
    expect(t.storage.objects.size).toBe(objectsBeforeFail);
  });

  it("supports generate_invoice (default off + opt-in), MCP tools, and leaves bulk expense invoice unchanged", async () => {
    const { raw, call, createExpense, attachmentsOf } = await setup();
    const e1 = await createExpense(
      { vendor: "Domain", amount: "20.00", projectSourceId: "p-web" },
      { bytes: PDF, filename: "domain.pdf" },
    );
    const e2 = await createExpense(
      { vendor: "Hosting", amount: "30.00" },
      { bytes: PNG, filename: "hosting.png" },
    );
    const eNoReceipt = await createExpense({ vendor: "Stamps", amount: "5.00" });

    // Preview exposes hasReceipt on expense lines.
    const preview = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      includeExpenses: "all",
      preview: true,
    });
    expect(preview.status).toBe(200);
    expect(
      preview.json.preview.extraLines.map((l: any) => [l.expenseSourceId, l.hasReceipt]),
    ).toEqual([
      [e1.expenseId, true],
      [e2.expenseId, true],
      [eNoReceipt.expenseId, false],
    ]);

    // Project generate_invoice with includeExpenseReceipts: true copies e1's receipt.
    const projInv = await call("POST", "/api/resources/projects/p-web/actions/generate_invoice", {
      includeExpenses: true,
      includeExpenseReceipts: true,
    });
    expect(projInv.status, JSON.stringify(projInv.json)).toBe(200);
    expect((await attachmentsOf(projInv.json.invoiceSourceId)).map((a) => a.filename)).toEqual([
      "domain.pdf",
    ]);

    // Client generate_invoice without includeExpenseReceipts defaults OFF (does not attach e2).
    const defaultOffGen = await call(
      "POST",
      "/api/resources/timeEntries/all/actions/generate_invoice",
      { clientSourceId: "c-acme", includeExpenses: "all" },
    );
    expect(defaultOffGen.status).toBe(200);
    expect(await attachmentsOf(defaultOffGen.json.invoiceSourceId)).toEqual([]);

    // MCP generate_invoice_from_time and create_invoice attach receipts when opted in.
    const e3 = await createExpense(
      { vendor: "CDN", amount: "25.00" },
      { bytes: makePng(55), filename: "cdn.png" },
    );
    const pat = await call("POST", "/api/auth/tokens", { name: "MCP test", readOnly: false });
    expect(pat.status).toBe(201);
    const mcpGen = await raw(
      "/api/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat.json.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "generate_invoice_from_time",
            arguments: {
              clientSourceId: "c-acme",
              includeExpenses: "all",
              includeExpenseReceipts: true,
            },
          },
        }),
      },
      "",
    );
    expect(mcpGen.status).toBe(200);
    const mcpPayload = JSON.parse(((await mcpGen.json()) as any).result.content[0].text);
    expect(mcpPayload.ok).toBe(true);
    expect((await attachmentsOf(mcpPayload.invoiceSourceId)).map((a) => a.filename)).toEqual([
      "cdn.png",
    ]);

    const eMcp = await createExpense(
      { vendor: "Cloud", amount: "45.00" },
      { bytes: makePng(66), filename: "cloud.png" },
    );
    const mcpCreate = await raw(
      "/api/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${pat.json.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "create_invoice",
            arguments: {
              data: {
                clientSourceId: "c-acme",
                currencyCode: "USD",
                includeExpenseReceipts: true,
                lines: [{ name: "Cloud", qty: 1, unitCost: 45, expenseSourceId: eMcp.expenseId }],
              },
            },
          },
        }),
      },
      "",
    );
    expect(mcpCreate.status).toBe(200);
    const mcpCreatePayload = JSON.parse(((await mcpCreate.json()) as any).result.content[0].text);
    expect(mcpCreatePayload.ok).toBe(true);
    expect((await attachmentsOf(mcpCreatePayload.data.sourceId)).map((a) => a.filename)).toEqual([
      "cloud.png",
    ]);

    // Bulk Generate Invoice from Expenses stays unchanged (does not silently opt into sharing receipts).
    const eBulk = await createExpense(
      { vendor: "Supplies", amount: "18.00" },
      { bytes: PDF, filename: "supplies.pdf" },
    );
    const listed = (await call("GET", `/api/expenses/${eBulk.expenseId}`)).json.data.expense;
    const plan = bulkExpenseInvoice([listed], "USD");
    if (!("body" in plan)) throw new Error(plan.error);
    expect(plan.body).not.toHaveProperty("includeExpenseReceipts");
  });

  it("enforces permissions on create, update, generate_invoice, and isolates employee/invoice file access", async () => {
    const { t, ownerCookie, raw, call, createExpense, attachmentsOf } = await setup();

    const ownerExp = await createExpense(
      { vendor: "Hardware", amount: "99.00", clientSourceId: "c-acme", projectSourceId: "p-web" },
      { bytes: PDF, filename: "hardware.pdf" },
      ownerCookie,
    );
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId: "te-perm-1",
        projectSourceId: "p-web",
        clientSourceId: "c-acme",
        duration: 3600,
        startedAt: "2026-12-01T10:00:00",
        isLogged: true,
        billable: true,
        rawJson: {},
      })
      .run();

    const existingAcmeInvId = String(
      (
        await call(
          "POST",
          "/api/resources/invoices",
          {
            clientSourceId: "c-acme",
            currencyCode: "USD",
            lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
          },
          ownerCookie,
        )
      ).json.data.sourceId,
    );
    const preBilledExp = await createExpense(
      { vendor: "Pre-billed", amount: "40.00", clientSourceId: "c-acme" },
      { bytes: PNG, filename: "prebilled.png" },
      ownerCookie,
    );
    const preBilledInvId = String(
      (
        await call(
          "POST",
          "/api/resources/invoices",
          {
            clientSourceId: "c-acme",
            currencyCode: "USD",
            lines: [
              { name: "Pre-billed", qty: 1, unitCost: 40, expenseSourceId: preBilledExp.expenseId },
            ],
          },
          ownerCookie,
        )
      ).json.data.sourceId,
    );
    const existingGlobexInvId = String(
      (
        await call(
          "POST",
          "/api/resources/invoices",
          {
            clientSourceId: "c-globex",
            currencyCode: "USD",
            lines: [{ name: "Consulting", qty: 1, unitCost: 100 }],
          },
          ownerCookie,
        )
      ).json.data.sourceId,
    );

    // 1. Invoices write + NO Expenses module: 403 on create, update, both generate_invoice actions;
    // discount-only update without lines does NOT attach receipts of existing billed expenses.
    const noExpenses = createTeamMemberRecord(
      t.db,
      {
        email: "billing@example.com",
        firstName: "Pat",
        role: "admin",
        customPermissions: { modules: { expenses: false } },
      },
      { status: "Active" },
    );
    const noExpensesCookie = t.sessionCookie(noExpenses.userSourceId);
    const expLine = { name: "Hardware", qty: 1, unitCost: 99, expenseSourceId: ownerExp.expenseId };
    expect(
      (
        await call(
          "POST",
          "/api/resources/invoices",
          {
            clientSourceId: "c-acme",
            currencyCode: "USD",
            includeExpenseReceipts: true,
            lines: [expLine],
          },
          noExpensesCookie,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "PUT",
          `/api/resources/invoices/${existingAcmeInvId}`,
          { includeExpenseReceipts: true, lines: [expLine] },
          noExpensesCookie,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "PUT",
          `/api/resources/invoices/${preBilledInvId}`,
          { discountPercent: 10, includeExpenseReceipts: true },
          noExpensesCookie,
        )
      ).status,
    ).toBe(200);
    expect(await attachmentsOf(preBilledInvId)).toEqual([]);
    expect(
      (
        await call(
          "POST",
          "/api/resources/timeEntries/all/actions/generate_invoice",
          {
            clientSourceId: "c-acme",
            includeExpenses: "none",
            extraLines: [{ ...expLine, includeReceipt: true }],
          },
          noExpensesCookie,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "POST",
          "/api/resources/projects/p-web/actions/generate_invoice",
          { includeExpenses: false, extraLines: [{ ...expLine, includeReceipt: true }] },
          noExpensesCookie,
        )
      ).status,
    ).toBe(403);

    // 2. Client Access limited to Globex: 404 on create, update, generate_invoice for Acme expense.
    const globexOnly = createTeamMemberRecord(
      t.db,
      {
        email: "globex@example.com",
        firstName: "Gail",
        role: "admin",
        clientAccess: { mode: "specific", clientIds: ["c-globex"], excludedClientIds: [] },
      },
      { status: "Active" },
    );
    const globexCookie = t.sessionCookie(globexOnly.userSourceId);
    expect(
      (
        await call(
          "POST",
          "/api/resources/invoices",
          {
            clientSourceId: "c-globex",
            currencyCode: "USD",
            includeExpenseReceipts: true,
            lines: [expLine],
          },
          globexCookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "PUT",
          `/api/resources/invoices/${existingGlobexInvId}`,
          { includeExpenseReceipts: true, lines: [expLine] },
          globexCookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "POST",
          "/api/resources/timeEntries/all/actions/generate_invoice",
          {
            clientSourceId: "c-globex",
            includeExpenses: "none",
            extraLines: [{ ...expLine, includeReceipt: true }],
          },
          globexCookie,
        )
      ).status,
    ).toBe(404);

    // 3. Employee with Invoices write + view all time (own expenses only): 404 for owner's expense.
    const ownExpInvoicer = createTeamMemberRecord(
      t.db,
      {
        email: "invoicer@example.com",
        firstName: "Ira",
        role: "employee",
        assignedProjectIds: ["p-web"],
        customPermissions: {
          modules: { invoices: true },
          capabilities: { canCreateInvoices: true, canViewAllTimeEntries: true },
        },
      },
      { status: "Active" },
    );
    const ownExpInvoicerCookie = t.sessionCookie(ownExpInvoicer.userSourceId);
    expect(
      (
        await call(
          "POST",
          "/api/resources/invoices",
          {
            clientSourceId: "c-acme",
            currencyCode: "USD",
            includeExpenseReceipts: true,
            lines: [expLine],
          },
          ownExpInvoicerCookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "PUT",
          `/api/resources/invoices/${existingAcmeInvId}`,
          { includeExpenseReceipts: true, lines: [expLine] },
          ownExpInvoicerCookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "POST",
          "/api/resources/timeEntries/all/actions/generate_invoice",
          {
            clientSourceId: "c-acme",
            includeExpenses: "none",
            extraLines: [{ ...expLine, includeReceipt: true }],
          },
          ownExpInvoicerCookie,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await call(
          "POST",
          "/api/resources/projects/p-web/actions/generate_invoice",
          { includeExpenses: false, extraLines: [{ ...expLine, includeReceipt: true }] },
          ownExpInvoicerCookie,
        )
      ).status,
    ).toBe(404);

    // 4. Project manager without Invoices permission: generate_invoice attaches 0 receipts.
    const pm = createTeamMemberRecord(
      t.db,
      {
        email: "pm@example.com",
        firstName: "Morgan",
        role: "employee",
        assignedProjectIds: ["p-web"],
      },
      { status: "Active" },
    );
    t.db
      .update(schema.projects)
      .set({ projectManagerId: pm.userSourceId })
      .where(eq(schema.projects.sourceId, "p-web"))
      .run();
    const pmGen = await call(
      "POST",
      "/api/resources/projects/p-web/actions/generate_invoice",
      { includeExpenses: true, includeExpenseReceipts: true },
      t.sessionCookie(pm.userSourceId),
    );
    expect(pmGen.status).toBe(200);
    expect(await attachmentsOf(pmGen.json.invoiceSourceId)).toEqual([]);

    // 5. Isolation: an employee's expense receipt stays readable on their expense after an owner
    // bills it onto an invoice, while the invoice's copy carries no expense/email provenance.
    const employee = createTeamMemberRecord(
      t.db,
      {
        email: "employee@example.com",
        firstName: "Sam",
        role: "employee",
        assignedProjectIds: ["p-web"],
      },
      { status: "Active" },
    );
    const employeeCookie = t.sessionCookie(employee.userSourceId);
    const empExp = await createExpense(
      { vendor: "Lunch", amount: "22.00", projectSourceId: "p-web", clientSourceId: "c-acme" },
      { bytes: makePng(44), filename: "lunch.png" },
      employeeCookie,
    );
    t.sqlite
      .prepare("UPDATE files SET raw_json = ?, source_jwt = ? WHERE source_id = ?")
      .run(
        JSON.stringify({ origin: "email", subject: "Private Receipt Subject" }),
        "secret-jwt",
        empExp.fileSourceId,
      );

    const empInv = await call(
      "POST",
      "/api/resources/invoices",
      {
        clientSourceId: "c-acme",
        currencyCode: "USD",
        includeExpenseReceipts: true,
        lines: [{ name: "Lunch", qty: 1, unitCost: 22, expenseSourceId: empExp.expenseId }],
      },
      ownerCookie,
    );
    expect(empInv.status).toBe(201);
    const empInvId = String(empInv.json.data.sourceId);
    const [copiedAtt] = await attachmentsOf(empInvId);
    expect(copiedAtt.fileSourceId).not.toBe(empExp.fileSourceId);

    // Employee still reads their own receipt; cannot read the invoice copy.
    expect(
      (
        await raw(
          `/api/files/${encodeURIComponent(empExp.fileSourceId!)}/content`,
          {},
          employeeCookie,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await raw(
          `/api/files/${encodeURIComponent(copiedAtt.fileSourceId)}/content`,
          {},
          employeeCookie,
        )
      ).status,
    ).toBe(404);

    // Invoices-only admin reading the invoice attachment copy gets clean invoice metadata only
    // (no email subject, no source_jwt, no expense link) and cannot read the original expense file.
    const copyMeta = await call(
      "GET",
      `/api/files/${encodeURIComponent(copiedAtt.fileSourceId)}`,
      undefined,
      noExpensesCookie,
    );
    expect(copyMeta.status).toBe(200);
    expect(copyMeta.json.data.links.map((l: any) => l.entity_type)).toEqual(["invoice"]);
    expect(copyMeta.json.data.file.raw_json).not.toContain("Private Receipt Subject");
    expect(copyMeta.json.data.file.source_jwt).toBeNull();
    expect(
      (
        await raw(
          `/api/files/${encodeURIComponent(empExp.fileSourceId!)}/content`,
          {},
          noExpensesCookie,
        )
      ).status,
    ).toBe(404);
  });

  it("stages one receipt at a time and stops at the cap without reading past it", async () => {
    const { t, call, createExpense } = await setup();
    const capExpenses = [];
    for (let i = 0; i < 22; i++) {
      capExpenses.push(
        await createExpense(
          { vendor: `Cap ${i}`, amount: "10.00", clientSourceId: "c-acme" },
          { bytes: makePng(200 + i), filename: `cap-${i}.png` },
        ),
      );
    }
    const opLog: string[] = [];
    const origGet = t.storage.get.bind(t.storage);
    const origPut = t.storage.put.bind(t.storage);
    vi.spyOn(t.storage, "get").mockImplementation(async (key) => {
      opLog.push(`get:${key}`);
      return origGet(key);
    });
    vi.spyOn(t.storage, "put").mockImplementation(async (key, body, contentType) => {
      opLog.push(`put:${key}`);
      return origPut(key, body, contentType);
    });
    const objectsBeforeCap = t.storage.objects.size;
    const overCap = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: capExpenses.map((e, i) => ({
        name: `Cap ${i}`,
        qty: 1,
        unitCost: 10,
        expenseSourceId: e.expenseId,
      })),
    });

    expect(overCap.status).toBe(400);
    expect(overCap.json.error).toMatch(/at most 20 attachments/i);
    // Strict interleaving: 20 (get, put) pairs followed by the 21st get that triggers the cap;
    // receipt 22 is never read and all 20 staged objects are deleted.
    expect(opLog).toHaveLength(41);
    for (let i = 0; i < 20; i++) {
      expect(opLog[i * 2]).toMatch(/^get:/);
      expect(opLog[i * 2 + 1]).toMatch(/^put:/);
    }
    expect(opLog[40]).toMatch(/^get:/);
    expect(t.storage.objects.size).toBe(objectsBeforeCap);
  });

  it("rejects an invoice update with 409 when a concurrent edit lands during staging", async () => {
    const { t, call, createExpense, attachmentsOf } = await setup();
    const raceExp = await createExpense(
      { vendor: "Race Vendor", amount: "45.00", clientSourceId: "c-acme" },
      { bytes: makePng(301), filename: "race.png" },
    );
    const baseInv = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      notes: "Original note",
      lines: [{ name: "Initial", qty: 1, unitCost: 100 }],
    });
    expect(baseInv.status).toBe(201);
    const raceInvId = String(baseInv.json.data.sourceId);
    const fetchedBeforeRace = await call("GET", `/api/resources/invoices/${raceInvId}`);
    expect(fetchedBeforeRace.status).toBe(200);
    const raceVersion = String(fetchedBeforeRace.json.version);
    const objectsBeforeRace = t.storage.objects.size;
    const origPut = t.storage.put.bind(t.storage);
    let raced = false;
    vi.spyOn(t.storage, "put").mockImplementation(async (key, body, contentType) => {
      await origPut(key, body, contentType);
      if (!raced) {
        raced = true;
        const concurrent = await call("PUT", `/api/resources/invoices/${raceInvId}`, {
          notes: "Concurrent edit wins",
        });
        expect(concurrent.status).toBe(200);
      }
    });
    const staleUpdate = await call("PUT", `/api/resources/invoices/${raceInvId}`, {
      expectedVersion: raceVersion,
      includeExpenseReceipts: true,
      lines: [
        { name: "Initial", qty: 1, unitCost: 100 },
        { name: "Race Vendor", qty: 1, unitCost: 45, expenseSourceId: raceExp.expenseId },
      ],
    });

    expect(raced).toBe(true);
    expect(staleUpdate.status).toBe(409);
    expect(staleUpdate.json.conflict).toBe(true);
    expect(t.storage.objects.size).toBe(objectsBeforeRace);
    const afterRace = await call("GET", `/api/resources/invoices/${raceInvId}`);
    expect(afterRace.json.data.notes).toBe("Concurrent edit wins");
    expect(await attachmentsOf(raceInvId)).toEqual([]);
  });

  it("rejects an invoice save with 409 when an expense receipt changes during staging", async () => {
    const { t, call, createExpense } = await setup();
    const swapExp = await createExpense(
      { vendor: "Swap Vendor", amount: "33.00", clientSourceId: "c-acme" },
      { bytes: makePng(302), filename: "old-receipt.png" },
    );
    const objectsBeforeSwap = t.storage.objects.size;
    const invoicesBeforeSwap = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as {
      n: number;
    };
    const origPut = t.storage.put.bind(t.storage);
    let swapped = false;
    vi.spyOn(t.storage, "put").mockImplementation(async (key, body, contentType) => {
      await origPut(key, body, contentType);
      if (!swapped) {
        swapped = true;
        t.sqlite
          .prepare("DELETE FROM file_links WHERE entity_type = 'expense' AND entity_source_id = ?")
          .run(swapExp.expenseId);
        t.sqlite
          .prepare("DELETE FROM expense_attachments WHERE expense_source_id = ?")
          .run(swapExp.expenseId);
      }
    });
    const swapRes = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [{ name: "Swap Vendor", qty: 1, unitCost: 33, expenseSourceId: swapExp.expenseId }],
    });

    expect(swapped).toBe(true);
    expect(swapRes.status).toBe(409);
    expect(swapRes.json.conflict).toBe(true);
    expect(swapRes.json.error).toMatch(/receipt changed/i);
    expect(t.storage.objects.size).toBe(objectsBeforeSwap);
    expect((t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n).toBe(
      invoicesBeforeSwap.n,
    );
  });

  it("revalidates server-generated expense lines after staging and rejects 409 if amount or markup changed", async () => {
    const { t, call, createExpense } = await setup();
    const projExp = await createExpense(
      {
        vendor: "Cloud Host",
        amount: "50.00",
        clientSourceId: "c-acme",
        projectSourceId: "p-web",
      },
      { bytes: makePng(310), filename: "cloud.png" },
    );
    const clientExp = await createExpense(
      {
        vendor: "Hardware",
        amount: "80.00",
        clientSourceId: "c-acme",
      },
      { bytes: makePng(311), filename: "hw.png" },
    );
    const origPut = t.storage.put.bind(t.storage);

    // 1. Project generate_invoice: amount changes during staging -> 409, rolled back, no copies left.
    const objectsBeforeProj = t.storage.objects.size;
    const invoicesBeforeProj = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as {
      n: number;
    };
    let projRaced = false;
    const projSpy = vi
      .spyOn(t.storage, "put")
      .mockImplementation(async (key, body, contentType) => {
        await origPut(key, body, contentType);
        if (!projRaced) {
          projRaced = true;
          const edit = await call("PUT", `/api/resources/expenses/${projExp.expenseId}`, {
            amount: "95.00",
          });
          expect(edit.status).toBe(200);
        }
      });
    const projGen = await call("POST", "/api/resources/projects/p-web/actions/generate_invoice", {
      includeExpenses: true,
      includeExpenseReceipts: true,
    });
    projSpy.mockRestore();

    expect(projRaced).toBe(true);
    expect(projGen.status).toBe(409);
    expect(projGen.json.conflict).toBe(true);
    expect(t.storage.objects.size).toBe(objectsBeforeProj);
    expect((t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n).toBe(
      invoicesBeforeProj.n,
    );
    expect(
      (
        t.sqlite
          .prepare("SELECT status FROM expenses WHERE source_id = ?")
          .get(projExp.expenseId) as { status: number }
      ).status,
    ).toBe(1);

    // 2. Time-entries generate_invoice: markup changes during staging -> 409, rolled back, no copies left.
    const objectsBeforeTime = t.storage.objects.size;
    const invoicesBeforeTime = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as {
      n: number;
    };
    let timeRaced = false;
    const timeSpy = vi
      .spyOn(t.storage, "put")
      .mockImplementation(async (key, body, contentType) => {
        await origPut(key, body, contentType);
        if (!timeRaced) {
          timeRaced = true;
          const edit = await call("PUT", `/api/resources/expenses/${clientExp.expenseId}`, {
            markupPercent: "25",
          });
          expect(edit.status).toBe(200);
        }
      });
    const timeGen = await call("POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
      clientSourceId: "c-acme",
      includeExpenses: "all",
      includeExpenseReceipts: true,
    });
    timeSpy.mockRestore();

    expect(timeRaced).toBe(true);
    expect(timeGen.status).toBe(409);
    expect(timeGen.json.conflict).toBe(true);
    expect(t.storage.objects.size).toBe(objectsBeforeTime);
    expect((t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n).toBe(
      invoicesBeforeTime.n,
    );
    expect(
      (
        t.sqlite
          .prepare("SELECT status FROM expenses WHERE source_id = ?")
          .get(clientExp.expenseId) as { status: number }
      ).status,
    ).toBe(1);
  });

  it("revalidates client eligibility inside the transaction when a client is closed during staging", async () => {
    const { t, call, createExpense, attachmentsOf } = await setup();
    const createExp = await createExpense(
      { vendor: "Courier", amount: "29.00", clientSourceId: "c-acme" },
      { bytes: makePng(312), filename: "courier.png" },
    );
    const moveExp = await createExpense(
      { vendor: "Postage", amount: "14.00", clientSourceId: "c-acme" },
      { bytes: makePng(313), filename: "postage.png" },
    );
    const origPut = t.storage.put.bind(t.storage);

    // 1. Direct invoice creation: client is deleted mid-staging -> 409, rolled back, no staged copies.
    const objectsBeforeCreate = t.storage.objects.size;
    const invoicesBeforeCreate = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as {
      n: number;
    };
    let closedOnCreate = false;
    const createSpy = vi
      .spyOn(t.storage, "put")
      .mockImplementation(async (key, body, contentType) => {
        await origPut(key, body, contentType);
        if (!closedOnCreate) {
          closedOnCreate = true;
          const del = await call("DELETE", "/api/resources/clients/c-acme");
          expect(del.status).toBe(200);
        }
      });
    const closedCreateRes = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [{ name: "Courier", qty: 1, unitCost: 29, expenseSourceId: createExp.expenseId }],
    });
    createSpy.mockRestore();

    expect(closedOnCreate).toBe(true);
    expect(closedCreateRes.status).toBe(409);
    expect(t.storage.objects.size).toBe(objectsBeforeCreate);
    expect((t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n).toBe(
      invoicesBeforeCreate.n,
    );
    expect(
      (
        t.sqlite
          .prepare("SELECT status FROM expenses WHERE source_id = ?")
          .get(createExp.expenseId) as { status: number }
      ).status,
    ).toBe(1);

    // Restore c-acme, then test moving an existing invoice onto c-globex when c-globex is closed mid-staging.
    expect((await call("POST", "/api/resources/clients/c-acme/actions/restore")).status).toBe(200);
    const existingInv = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Setup", qty: 1, unitCost: 100 }],
    });
    expect(existingInv.status).toBe(201);
    const invId = String(existingInv.json.data.sourceId);

    const objectsBeforeMove = t.storage.objects.size;
    let closedOnMove = false;
    const moveSpy = vi
      .spyOn(t.storage, "put")
      .mockImplementation(async (key, body, contentType) => {
        await origPut(key, body, contentType);
        if (!closedOnMove) {
          closedOnMove = true;
          const del = await call("DELETE", "/api/resources/clients/c-globex");
          expect(del.status).toBe(200);
        }
      });
    const closedMoveRes = await call("PUT", `/api/resources/invoices/${invId}`, {
      clientSourceId: "c-globex",
      includeExpenseReceipts: true,
      lines: [
        { name: "Setup", qty: 1, unitCost: 100 },
        { name: "Postage", qty: 1, unitCost: 14, expenseSourceId: moveExp.expenseId },
      ],
    });
    moveSpy.mockRestore();

    expect(closedOnMove).toBe(true);
    expect(closedMoveRes.status).toBe(409);
    expect(t.storage.objects.size).toBe(objectsBeforeMove);
    const afterFailedMove = await call("GET", `/api/resources/invoices/${invId}`);
    expect(afterFailedMove.json.data.clientSourceId).toBe("c-acme");
    expect(await attachmentsOf(invId)).toEqual([]);
  });

  it("fails with an actionable 409 when a recorded storage object is missing, while skipping metadata-only imports", async () => {
    const { t, call, createExpense, attachmentsOf } = await setup();
    const metaOnlyExp = await createExpense({
      vendor: "Legacy Import",
      amount: "19.00",
      clientSourceId: "c-acme",
    });
    t.db
      .insert(schema.files)
      .values({
        sourceId: "f-meta-only",
        originalFilename: "legacy.jpg",
        mediaType: "image/jpeg",
        localPath: null,
        storageStatus: "metadata_only",
        rawJson: {},
      })
      .run();
    t.db
      .insert(schema.expenseAttachments)
      .values({
        sourceId: "meta-only-1",
        expenseSourceId: metaOnlyExp.expenseId,
        fileSourceId: "f-meta-only",
        mediaType: "image/jpeg",
        rawJson: {},
      })
      .run();
    const metaInv = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [
        { name: "Legacy Import", qty: 1, unitCost: 19, expenseSourceId: metaOnlyExp.expenseId },
      ],
    });
    expect(metaInv.status).toBe(201);
    expect(await attachmentsOf(String(metaInv.json.data.sourceId))).toEqual([]);

    const goodExp = await createExpense(
      { vendor: "Good Stored", amount: "20.00", clientSourceId: "c-acme" },
      { bytes: makePng(303), filename: "good.png" },
    );
    const missingObjExp = await createExpense(
      { vendor: "Missing Blob", amount: "25.00", clientSourceId: "c-acme" },
      { bytes: makePng(304), filename: "missing.png" },
    );
    t.storage.objects.delete(missingObjExp.localPath!);
    const objectsBeforeMissing = t.storage.objects.size;
    const missingRes = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [
        { name: "Good Stored", qty: 1, unitCost: 20, expenseSourceId: goodExp.expenseId },
        { name: "Missing Blob", qty: 1, unitCost: 25, expenseSourceId: missingObjExp.expenseId },
      ],
    });
    expect(missingRes.status).toBe(409);
    expect(missingRes.json.error).toMatch(/missing\.png.*missing from storage/i);
    expect(t.storage.objects.size).toBe(objectsBeforeMissing);
  });

  it("cleans up all attempted storage keys on write failure and logs cleanup errors without masking the write error", async () => {
    const { t, call, createExpense } = await setup();
    const writeExp1 = await createExpense(
      { vendor: "Write 1", amount: "11.00", clientSourceId: "c-acme" },
      { bytes: makePng(305), filename: "w1.png" },
    );
    const writeExp2 = await createExpense(
      { vendor: "Write 2", amount: "12.00", clientSourceId: "c-acme" },
      { bytes: makePng(306), filename: "w2.png" },
    );
    const origPut = t.storage.put.bind(t.storage);
    const objectsBeforeFail = t.storage.objects.size;
    const invoicesBeforeFail = t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as {
      n: number;
    };

    // Ambiguous failure on the 2nd put (writes key then throws): both attempted keys are deleted.
    let putCalls = 0;
    const failPutSpy = vi
      .spyOn(t.storage, "put")
      .mockImplementation(async (key, body, contentType) => {
        putCalls++;
        await origPut(key, body, contentType);
        if (putCalls === 2) throw new Error("Simulated R2 write timeout");
      });
    const failedWriteRes = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [
        { name: "Write 1", qty: 1, unitCost: 11, expenseSourceId: writeExp1.expenseId },
        { name: "Write 2", qty: 1, unitCost: 12, expenseSourceId: writeExp2.expenseId },
      ],
    });
    failPutSpy.mockRestore();

    expect(failedWriteRes.status).toBe(500);
    expect(t.storage.objects.size).toBe(objectsBeforeFail);
    expect((t.sqlite.prepare("SELECT COUNT(*) AS n FROM invoices").get() as { n: number }).n).toBe(
      invoicesBeforeFail.n,
    );

    // Cleanup failure is logged without masking the original write failure.
    let putCalls2 = 0;
    vi.spyOn(t.storage, "put").mockImplementation(async (key, body, contentType) => {
      putCalls2++;
      await origPut(key, body, contentType);
      if (putCalls2 === 2) throw new OpError(503, "Original storage write error");
    });
    const origDelete = t.storage.delete!.bind(t.storage);
    vi.spyOn(t.storage, "delete").mockImplementation(async (key) => {
      await origDelete(key);
      throw new Error("Simulated delete error");
    });
    const errLogSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const maskedCheck = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [
        { name: "Write 1", qty: 1, unitCost: 11, expenseSourceId: writeExp1.expenseId },
        { name: "Write 2", qty: 1, unitCost: 12, expenseSourceId: writeExp2.expenseId },
      ],
    });

    expect(errLogSpy).toHaveBeenCalledWith(
      "[BosBooks] Failed to delete staged receipt copy",
      expect.any(String),
      expect.any(Error),
    );
    expect(maskedCheck.status).toBe(503);
    expect(maskedCheck.json.error).toBe("Original storage write error");
    expect(t.storage.objects.size).toBe(objectsBeforeFail);
  });

  it("preserves PDF-disabled template defaults when includeAttachments is omitted on send_by_email", async () => {
    const { t, call, createExpense } = await setup();
    const exp = await createExpense(
      { vendor: "Courier", amount: "11.00", clientSourceId: "c-acme" },
      { bytes: makePng(307), filename: "courier.png" },
    );
    const sentEmails: Array<{ attachments?: Array<{ filename: string }> }> = [];
    configureEmailBinding({
      async send(msg: Parameters<EmailBinding["send"]>[0]) {
        sentEmails.push({
          attachments: msg.attachments?.map((a) => ({ filename: a.filename })),
        });
        return { messageId: `msg-${sentEmails.length}` };
      },
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    const listInv = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      includeExpenseReceipts: true,
      lines: [{ name: "Courier", qty: 1, unitCost: 11, expenseSourceId: exp.expenseId }],
    });
    expect(listInv.status).toBe(201);
    const listInvId = String(listInv.json.data.sourceId);

    // Default list send when template disables PDF (`includeAttachments` omitted): no attachments.
    const pdfOffDefault = await call(
      "POST",
      `/api/resources/invoices/${listInvId}/actions/send_by_email`,
      {
        to: "client@example.com",
        subject: "No PDF",
        message: "Default",
        attachPdf: false,
      },
    );
    expect(pdfOffDefault.status).toBe(200);
    expect(sentEmails.at(-1)?.attachments ?? []).toEqual([]);

    // User explicitly checks Include attachments even with `attachPdf: false`: receipt is sent.
    const pdfOffExplicitOn = await call(
      "POST",
      `/api/resources/invoices/${listInvId}/actions/send_by_email`,
      {
        to: "client@example.com",
        subject: "No PDF, yes receipt",
        message: "Explicit",
        attachPdf: false,
        includeAttachments: true,
      },
    );
    expect(pdfOffExplicitOn.status).toBe(200);
    expect(sentEmails.at(-1)?.attachments?.map((a) => a.filename)).toEqual(["courier.png"]);
  });

  it("does not reattach a manually removed receipt after failed email delivery and retry", async () => {
    const { t, call, createExpense, attachmentsOf } = await setup();
    const exp = await createExpense(
      { vendor: "Hotel", amount: "90.00", clientSourceId: "c-acme" },
      { bytes: makePng(320), filename: "hotel-retry.png" },
    );
    const inv = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      lines: [{ name: "Initial", qty: 1, unitCost: 100 }],
    });
    expect(inv.status).toBe(201);
    const invId = String(inv.json.data.sourceId);

    // 1. Save from edit dialog with includeReceipt: true; email delivery fails on first attempt.
    let attempt = 0;
    const delivered: Array<{ attachments?: Array<{ filename: string }> }> = [];
    configureEmailBinding({
      async send(msg: Parameters<EmailBinding["send"]>[0]) {
        attempt++;
        if (attempt === 1) throw new Error("Temporary SMTP failure");
        delivered.push({ attachments: msg.attachments?.map((a) => ({ filename: a.filename })) });
        return { messageId: `msg-${attempt}` };
      },
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });

    const editorLines = [
      { id: "l1", name: "Initial", description: "", rate: 100, qty: 1 },
      {
        id: "l2",
        name: "Hotel",
        description: "",
        rate: 90,
        qty: 1,
        expenseSourceId: exp.expenseId,
        includeReceipt: true,
      },
    ];
    const saveRes = await call("PUT", `/api/resources/invoices/${invId}`, {
      lines: editorLines.map((l) => ({
        name: l.name,
        qty: l.qty,
        unitCost: l.rate,
        ...(l.expenseSourceId ? { expenseSourceId: l.expenseSourceId } : {}),
        ...(l.includeReceipt ? { includeReceipt: true } : {}),
      })),
    });
    expect(saveRes.status).toBe(200);
    const savedVersion = String(saveRes.json.version);
    const copiedAtts = await attachmentsOf(invId);
    expect(copiedAtts.map((a) => a.filename)).toEqual(["hotel-retry.png"]);

    // Consume one-shot receipt flags after save succeeds (mirrors saveControl.markSaved & setPendingSendDoc).
    const consumedLines = clearPendingReceiptFlags(editorLines);
    expect(consumedLines[1].includeReceipt).toBeUndefined();

    // First email send fails.
    const failedSend = await call(
      "POST",
      `/api/resources/invoices/${invId}/actions/send_by_email`,
      {
        to: "client@example.com",
        subject: "Invoice",
        message: "Try 1",
        attachPdf: true,
        includeAttachments: true,
      },
    );
    expect(failedSend.status).toBe(502);

    // 2. User closes dialog and explicitly removes the copied attachment.
    const delAtt = await call(
      "DELETE",
      `/api/invoices/${invId}/attachments/${encodeURIComponent(copiedAtts[0].fileSourceId)}`,
    );
    expect(delAtt.status).toBe(200);
    expect(await attachmentsOf(invId)).toEqual([]);

    // 3. User retries save + send from the editor: removed receipt is NOT reattached, and retry
    // email sends with only the PDF (no receipt).
    const retrySave = await call("PUT", `/api/resources/invoices/${invId}`, {
      expectedVersion: savedVersion,
      lines: consumedLines.map((l) => ({
        name: l.name,
        qty: l.qty,
        unitCost: l.rate,
        ...(l.expenseSourceId ? { expenseSourceId: l.expenseSourceId } : {}),
        ...(l.includeReceipt ? { includeReceipt: true } : {}),
      })),
    });
    expect(retrySave.status).toBe(200);
    expect(await attachmentsOf(invId)).toEqual([]);

    const retrySend = await call("POST", `/api/resources/invoices/${invId}/actions/send_by_email`, {
      to: "client@example.com",
      subject: "Invoice",
      message: "Try 2",
      attachPdf: true,
      includeAttachments: true,
    });
    expect(retrySend.status).toBe(200);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].attachments?.map((a) => a.filename)).toEqual([
      expect.stringMatching(/^Invoice-.*\.pdf$/),
    ]);
  });

  it("revalidates accounting lock date inside the transaction when books are locked during staging", async () => {
    const { t, call, createExpense, attachmentsOf } = await setup();
    const exp = await createExpense(
      { vendor: "Supplies", amount: "30.00", clientSourceId: "c-acme" },
      { bytes: makePng(321), filename: "supplies.png" },
    );
    const inv = await call("POST", "/api/resources/invoices", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      createDate: "2026-03-15",
      lines: [{ name: "March Work", qty: 1, unitCost: 200 }],
    });
    expect(inv.status).toBe(201);
    const invId = String(inv.json.data.sourceId);

    const origPut = t.storage.put.bind(t.storage);
    const objectsBefore = t.storage.objects.size;
    let lockedDuringStage = false;
    vi.spyOn(t.storage, "put").mockImplementation(async (key, body, contentType) => {
      await origPut(key, body, contentType);
      if (!lockedDuringStage) {
        lockedDuringStage = true;
        // Admin locks March while this update is staging R2 copies and attempting to move the
        // invoice into unlocked April.
        writeSettingsSection(t.db, "accounting", { financialLockDate: "2026-03-31" });
      }
    });

    const moveOutOfLocked = await call("PUT", `/api/resources/invoices/${invId}`, {
      createDate: "2026-04-10",
      includeExpenseReceipts: true,
      lines: [
        { name: "March Work", qty: 1, unitCost: 200 },
        { name: "Supplies", qty: 1, unitCost: 30, expenseSourceId: exp.expenseId },
      ],
    });

    expect(lockedDuringStage).toBe(true);
    expect(moveOutOfLocked.status).toBe(409);
    expect(moveOutOfLocked.json.error).toMatch(/lock/i);
    // Full rollback + cleanup: invoice keeps original March date, expense stays unbilled, no copies left.
    expect(t.storage.objects.size).toBe(objectsBefore);
    const afterLock = await call("GET", `/api/resources/invoices/${invId}`);
    expect(afterLock.json.data.createDate).toBe("2026-03-15");
    expect(await attachmentsOf(invId)).toEqual([]);
    expect(
      (
        t.sqlite.prepare("SELECT status FROM expenses WHERE source_id = ?").get(exp.expenseId) as {
          status: number;
        }
      ).status,
    ).toBe(1);
  });
});

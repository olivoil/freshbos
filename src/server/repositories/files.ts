import { and, asc, eq, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { proposalSectionFileIds, richTextFileIds } from "../../shared/rich-text";
import {
  bills,
  clients,
  estimates,
  expenseAttachments,
  expenses,
  fileLinks,
  files,
  invoices,
  projects,
} from "../../db/schema";

/** Entity types an uploaded file can be attached to. */
export const FILE_ENTITY_TYPES = [
  "expense",
  "invoice",
  "estimate",
  "client",
  "bill",
  "business",
  "logo",
  "project",
] as const;
export type FileEntityType = (typeof FILE_ENTITY_TYPES)[number];

export function isFileEntityType(value: string): value is FileEntityType {
  return (FILE_ENTITY_TYPES as readonly string[]).includes(value);
}

/** Normalizes a link relation name ("receipt", "attachment", ...). */
export function cleanRelation(relation: string | null | undefined): string {
  return (
    String(relation ?? "")
      .replaceAll(/[^a-z0-9_-]/gi, "")
      .slice(0, 40) || "attachment"
  );
}

/** True when the entity exists (entity types without a table of their own always pass). */
export function fileEntityExists(
  db: DatabaseClient,
  entityType: FileEntityType,
  entitySourceId: string,
): boolean {
  const table =
    entityType === "expense"
      ? expenses
      : entityType === "invoice"
        ? invoices
        : entityType === "estimate"
          ? estimates
          : entityType === "client"
            ? clients
            : entityType === "bill"
              ? bills
              : entityType === "project"
                ? projects
                : null;
  if (!table) return true;
  return Boolean(
    db.select({ id: table.id }).from(table).where(eq(table.sourceId, entitySourceId)).get(),
  );
}

/**
 * Links a stored file to an entity. For expenses it also records the receipt attachment and
 * flags the expense as having a receipt. Linking the same file to the same entity twice is a no-op.
 */
export function linkFileToEntity(
  db: DatabaseClient,
  input: {
    fileSourceId: string;
    entityType: FileEntityType;
    entitySourceId: string;
    relation?: string | null;
  },
): { created: boolean } {
  const file = db.select().from(files).where(eq(files.sourceId, input.fileSourceId)).get();
  if (!file) throw Object.assign(new Error("File not found"), { status: 404 });
  const relation = cleanRelation(input.relation);
  const existing = db
    .select({ id: fileLinks.id })
    .from(fileLinks)
    .where(
      and(
        eq(fileLinks.fileSourceId, input.fileSourceId),
        eq(fileLinks.entityType, input.entityType),
        eq(fileLinks.entitySourceId, input.entitySourceId),
      ),
    )
    .get();
  if (existing) return { created: false };

  // An expense has one receipt: attaching a new receipt replaces (detaches) the previous one.
  if (input.entityType === "expense" && relation === "receipt")
    detachExpenseReceipts(db, input.entitySourceId);

  db.insert(fileLinks)
    .values({
      fileSourceId: input.fileSourceId,
      entityType: input.entityType,
      entitySourceId: input.entitySourceId,
      relation,
    })
    .run();
  if (input.entityType === "expense") {
    const id = crypto.randomUUID();
    db.insert(expenseAttachments)
      .values({
        sourceId: id,
        expenseSourceId: input.entitySourceId,
        jwt: null,
        mediaType: file.mediaType,
        fileSourceId: input.fileSourceId,
        rawJson: { id, media_type: file.mediaType, jwt: null, localPath: file.localPath },
      })
      .run();
    db.update(expenses)
      .set(receiptFlag(true))
      .where(eq(expenses.sourceId, input.entitySourceId))
      .run();
  }
  return { created: true };
}

/** The expense's receipt flag, in its column and in its FreshBooks-shaped raw JSON (has_receipt). */
function receiptFlag(value: boolean) {
  return {
    hasReceipt: value,
    updatedAt: new Date().toISOString(),
    rawJson: sql`json_set(COALESCE(${expenses.rawJson}, '{}'), '$.has_receipt', json(${value ? "true" : "false"}))`,
  };
}

/**
 * Detaches every receipt/attachment from an expense: removes the attachment rows and the expense's
 * file links and clears has_receipt. The files themselves stay in Uploads (they can be deleted there).
 */
export function detachExpenseReceipts(db: DatabaseClient, expenseSourceId: string): void {
  db.delete(expenseAttachments)
    .where(eq(expenseAttachments.expenseSourceId, expenseSourceId))
    .run();
  db.delete(fileLinks)
    .where(and(eq(fileLinks.entityType, "expense"), eq(fileLinks.entitySourceId, expenseSourceId)))
    .run();
  db.update(expenses).set(receiptFlag(false)).where(eq(expenses.sourceId, expenseSourceId)).run();
}

/**
 * Attaches an already stored file as the expense's receipt (replacing any previous receipt), or
 * detaches the receipt when `fileSourceId` is null.
 */
export function setExpenseReceipt(
  db: DatabaseClient,
  expenseSourceId: string,
  fileSourceId: string | null,
): void {
  if (!fileSourceId) {
    detachExpenseReceipts(db, expenseSourceId);
    return;
  }
  if (!db.select({ id: files.id }).from(files).where(eq(files.sourceId, fileSourceId)).get()) {
    throw Object.assign(new Error("Receipt file not found"), { status: 404 });
  }
  linkFileToEntity(db, {
    fileSourceId,
    entityType: "expense",
    entitySourceId: expenseSourceId,
    relation: "receipt",
  });
}

/** The relation of an image shown inside a record's rich text (proposal sections, agreements). */
export const INLINE_IMAGE_RELATION = "inline-image";

/**
 * Links every image a record's rich text shows to that record (relation `inline-image`), and
 * drops the links of images it no longer shows. Opening the image then needs the record's own
 * permission (src/server/ops/domain-files.ts), instead of being an unlinked upload anyone on the
 * team could open by id, and the unlinked-image purge leaves it alone. Ids of files that don't
 * exist are ignored. `content` is an estimate's proposal sections, or an agreement's or agreement
 * template's HTML.
 */
export function syncInlineImageLinks(
  db: DatabaseClient,
  entityType: "estimate" | "agreement" | "agreement_template",
  entitySourceId: string,
  content: unknown,
): void {
  const wanted = new Set(
    entityType === "estimate" ? proposalSectionFileIds(content) : richTextFileIds(content),
  );
  const current = db
    .select({ id: fileLinks.id, fileSourceId: fileLinks.fileSourceId })
    .from(fileLinks)
    .where(
      and(
        eq(fileLinks.entityType, entityType),
        eq(fileLinks.entitySourceId, entitySourceId),
        eq(fileLinks.relation, INLINE_IMAGE_RELATION),
      ),
    )
    .all();
  for (const link of current) {
    if (wanted.has(link.fileSourceId)) wanted.delete(link.fileSourceId);
    else db.delete(fileLinks).where(eq(fileLinks.id, link.id)).run();
  }
  for (const fileSourceId of wanted) {
    if (!db.select({ id: files.id }).from(files).where(eq(files.sourceId, fileSourceId)).get())
      continue;
    db.insert(fileLinks)
      .values({ fileSourceId, entityType, entitySourceId, relation: INLINE_IMAGE_RELATION })
      .run();
  }
}

/** Entity types whose files are part of the business setup and can't be deleted from Uploads. */
const PROTECTED_FILE_ENTITIES = new Set<string>(["logo", "business"]);

/**
 * Deletes a stored file's database rows: the file, its links and any expense attachments that point
 * at it (those expenses lose their receipt flag when no other attachment is left). Returns the
 * storage key to delete, or null when the file isn't stored locally.
 */
export function deleteFileRecord(
  db: DatabaseClient,
  fileSourceId: string,
): { storageKey: string | null } {
  const file = db.select().from(files).where(eq(files.sourceId, fileSourceId)).get();
  if (!file) throw Object.assign(new Error("File not found"), { status: 404 });
  const links = db.select().from(fileLinks).where(eq(fileLinks.fileSourceId, fileSourceId)).all();
  if (links.some((l) => PROTECTED_FILE_ENTITIES.has(l.entityType))) {
    throw Object.assign(
      new Error(
        "This file is used by your business profile (logo). Replace it in Settings instead.",
      ),
      { status: 409 },
    );
  }
  // An image in an agreement that was sent is part of what was signed (its fingerprint, #409).
  const inSentAgreement = links.some((l) => {
    if (l.entityType !== "agreement") return false;
    const row = db.get<{ status: string }>(
      sql`SELECT status FROM agreements WHERE source_id = ${l.entitySourceId}`,
    );
    return row !== undefined && row.status !== "draft";
  });
  if (inSentAgreement)
    throw Object.assign(
      new Error("This image is part of an agreement that was sent, so it can't be deleted."),
      { status: 409 },
    );
  const attachmentRows = db
    .select()
    .from(expenseAttachments)
    .where(eq(expenseAttachments.fileSourceId, fileSourceId))
    .all();
  db.delete(expenseAttachments).where(eq(expenseAttachments.fileSourceId, fileSourceId)).run();
  db.delete(fileLinks).where(eq(fileLinks.fileSourceId, fileSourceId)).run();
  db.delete(files).where(eq(files.sourceId, fileSourceId)).run();
  for (const expenseSourceId of new Set(attachmentRows.map((a) => a.expenseSourceId))) {
    const left = db
      .select({ id: expenseAttachments.id })
      .from(expenseAttachments)
      .where(eq(expenseAttachments.expenseSourceId, expenseSourceId))
      .get();
    if (!left) {
      db.update(expenses)
        .set(receiptFlag(false))
        .where(eq(expenses.sourceId, expenseSourceId))
        .run();
    }
  }
  return { storageKey: file.localPath ?? null };
}

/** Documents that carry client-facing attachments (FreshBooks: invoice and estimate attachments). */
export type AttachmentDocumentKind = "invoice" | "estimate";

/** Records with a list of files: invoices and estimates, projects (project files) and bills (the vendor's bill). */
export type AttachmentOwnerKind = AttachmentDocumentKind | "project" | "bill";

/** Most files one document can carry: keeps emails and the portal list a sensible size. */
export const MAX_DOCUMENT_ATTACHMENTS = 20;

/** The link relation of a file attached to an invoice or estimate. */
export const DOCUMENT_ATTACHMENT_RELATION = "attachment";

export type DocumentAttachment = {
  fileSourceId: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
  /** Storage key: never sent to a client. */
  localPath: string | null;
  uploadedAt: string | null;
  /** The client who uploaded it from the client portal (project files); null for the team's. */
  uploadedByClient: string | null;
  /** The email address they were signed in with. */
  uploadedByEmail: string | null;
  /** The project discussion post it was shared with, if any. */
  commentSourceId: string | null;
};

function rawText(raw: unknown, key: string): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = (raw as Record<string, unknown>)[key];
  return typeof v === "string" && v ? v : null;
}

/** The files attached to an invoice, estimate or project, oldest first. */
export function listDocumentAttachments(
  db: DatabaseClient,
  kind: AttachmentOwnerKind,
  documentSourceId: string,
): DocumentAttachment[] {
  return db
    .select({ file: files })
    .from(fileLinks)
    .innerJoin(files, eq(files.sourceId, fileLinks.fileSourceId))
    .where(
      and(
        eq(fileLinks.entityType, kind),
        eq(fileLinks.entitySourceId, documentSourceId),
        eq(fileLinks.relation, DOCUMENT_ATTACHMENT_RELATION),
      ),
    )
    .orderBy(asc(files.id))
    .all()
    .map(({ file }) => ({
      fileSourceId: file.sourceId ?? "",
      filename: file.originalFilename || "file",
      mediaType: file.mediaType === "image/jpg" ? "image/jpeg" : (file.mediaType ?? ""),
      byteLength: file.byteLength ?? null,
      localPath: file.localPath ?? null,
      uploadedAt: file.downloadedAt ?? null,
      uploadedByClient: rawText(file.rawJson, "uploadedByClient"),
      uploadedByEmail: rawText(file.rawJson, "uploadedByEmail"),
      commentSourceId: rawText(file.rawJson, "commentSourceId"),
    }));
}

/**
 * Removes a file from an invoice or estimate. The file itself (and its stored bytes) is deleted
 * when nothing else links to it; otherwise only this link goes. Returns the storage key to delete.
 */
export function detachDocumentAttachment(
  db: DatabaseClient,
  kind: AttachmentOwnerKind,
  documentSourceId: string,
  fileSourceId: string,
): { storageKey: string | null } {
  const linkWhere = and(
    eq(fileLinks.fileSourceId, fileSourceId),
    eq(fileLinks.entityType, kind),
    eq(fileLinks.entitySourceId, documentSourceId),
    eq(fileLinks.relation, DOCUMENT_ATTACHMENT_RELATION),
  );
  if (!db.select({ id: fileLinks.id }).from(fileLinks).where(linkWhere).get()) {
    throw Object.assign(new Error("Attachment not found"), { status: 404 });
  }
  const others = db
    .select({ id: fileLinks.id })
    .from(fileLinks)
    .where(eq(fileLinks.fileSourceId, fileSourceId))
    .all();
  if (others.length > 1) {
    db.delete(fileLinks).where(linkWhere).run();
    return { storageKey: null };
  }
  return deleteFileRecord(db, fileSourceId);
}

export type StoredReceiptFile = {
  sourceId: string;
  originalFilename: string | null;
  mediaType: string | null;
  localPath: string;
  sha256: string | null;
};

/**
 * Indexed query for stored receipt files of an expense (oldest first), skipping metadata-only
 * FreshBooks imports that have no stored bytes (`local_path` missing). Starts from the indexed
 * expense reference tables (`expense_attachments_expense_idx` and `file_links_entity_idx`) before
 * joining `files` by its unique `source_id` index.
 */
export function expenseReceiptFileIdsQuery(expenseSourceId: string) {
  return sql`SELECT f.source_id, f.original_filename, f.media_type, f.local_path, f.sha256
        FROM (
          SELECT ea.file_source_id
          FROM expense_attachments ea
          WHERE ea.expense_source_id = ${expenseSourceId}
            AND ea.file_source_id IS NOT NULL
          UNION
          SELECT fl.file_source_id
          FROM file_links fl
          WHERE fl.entity_type = 'expense'
            AND fl.entity_source_id = ${expenseSourceId}
        ) refs
        JOIN files f ON f.source_id = refs.file_source_id
        WHERE f.local_path IS NOT NULL AND f.local_path <> ''
        ORDER BY f.id ASC`;
}

export function expenseReceiptFiles(
  db: DatabaseClient,
  expenseSourceId: string,
): StoredReceiptFile[] {
  const rows = db.all<{
    source_id: string;
    original_filename: string | null;
    media_type: string | null;
    local_path: string;
    sha256: string | null;
  }>(expenseReceiptFileIdsQuery(expenseSourceId));
  return rows
    .filter((r) => Boolean(r.source_id && r.local_path))
    .map((r) => ({
      sourceId: r.source_id,
      originalFilename: r.original_filename ?? null,
      mediaType: r.media_type ?? null,
      localPath: r.local_path,
      sha256: r.sha256 ?? null,
    }));
}

/**
 * Single source of truth for which billed expenses on an invoice create/update/generate payload
 * request receipt attachment, used by `prepareExpenseReceiptCopies` so authorization and copy
 * staging always evaluate the exact same expense IDs. Returns `[]` when no `lines` were
 * explicitly provided in `body`.
 */
export function selectExpenseReceiptIds(
  body: Record<string, unknown>,
  existingLines: ReadonlyArray<{ name?: unknown; expenseSourceId?: unknown }> = [],
): string[] {
  const includeAll = body.includeExpenseReceipts === true || body.include_expense_receipts === true;
  let rawLines = body.lines ?? body.linesJson ?? body.lines_json;
  if (typeof rawLines === "string") {
    try {
      rawLines = JSON.parse(rawLines);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(rawLines)) return [];
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const sentExpenseLinks = rawLines.some(
    (l) =>
      isObj(l) &&
      (l.expenseSourceId !== undefined ||
        l.expense_source_id !== undefined ||
        l.expenseid !== undefined),
  );
  const out: string[] = [];
  rawLines.forEach((item, i) => {
    if (!isObj(item)) return;
    let rawExp =
      item.expenseSourceId ??
      item.expense_source_id ??
      (item.expenseid && Number(item.expenseid) > 0 ? item.expenseid : null);
    if (!rawExp && !sentExpenseLinks) {
      const old = existingLines[i];
      if (old && (old.name ?? null) === (item.name ?? null) && old.expenseSourceId) {
        rawExp = old.expenseSourceId;
      }
    }
    const expId = rawExp === null || rawExp === undefined ? "" : String(rawExp).trim();
    if (!expId) return;
    const lineFlag =
      typeof item.includeReceipt === "boolean"
        ? item.includeReceipt
        : typeof item.include_receipt === "boolean"
          ? item.include_receipt
          : undefined;
    if (lineFlag === true || (lineFlag !== false && includeAll)) {
      if (!out.includes(expId)) out.push(expId);
    }
  });
  return out;
}

/**
 * FreshBooks time entries carry the numeric identity_id of whoever logged them. The owner imported
 * from users/me is stored under that identity id, but other team members are stored as
 * `fb-team-<uuid>` (src/importers/journal-and-team.ts), so their imported time would otherwise
 * show as "Former team member" and miss the Team Member filter.
 *
 * This maps each FreshBooks identity id to the BosBooks user it belongs to:
 * - users.raw_json.freshbooks_identity_id, saved by later imports
 * - the imported team member payload in source_records / generic_resources, which already holds
 *   identity_id, so books imported before that field was saved resolve without importing again
 * Members with no identity_id (invited, never signed in to FreshBooks) have no time to map.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { genericResources, sourceRecords, users } from "../../db/schema";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return String(value);
}

/** FreshBooks identity id -> BosBooks user source id. */
export function freshbooksIdentityToUser(db: DatabaseClient): Map<string, string> {
  const map = new Map<string, string>();
  let allUsers: Array<{
    sourceId: string;
    email: string | null;
    rawJson: unknown;
  }> = [];
  try {
    allUsers = db
      .select({ sourceId: users.sourceId, email: users.email, rawJson: users.rawJson })
      .from(users)
      .all();
  } catch {
    return map;
  }

  const bySource = new Map(allUsers.map((u) => [u.sourceId, u]));
  const byEmail = new Map<string, string>();
  const byTeamUuid = new Map<string, string>();
  for (const u of allUsers) {
    const email = u.email?.trim().toLowerCase();
    if (email && !byEmail.has(email)) byEmail.set(email, u.sourceId);
    const raw = parse(u.rawJson);
    const uuid = text(raw.freshbooks_team_member_uuid);
    if (uuid && !byTeamUuid.has(uuid)) byTeamUuid.set(uuid, u.sourceId);
    const saved = text(raw.freshbooks_identity_id);
    if (saved && !map.has(saved) && saved !== u.sourceId) map.set(saved, u.sourceId);
  }

  const link = (rawValue: unknown, sourceId: string) => {
    const raw = parse(rawValue);
    const identity = text(raw.identity_id);
    if (!identity) return;
    const uuid = text(raw.uuid ?? raw.id) ?? sourceId;
    const email = text(raw.email)?.trim().toLowerCase() ?? null;
    const userId =
      (bySource.has(identity) ? identity : null) ??
      bySource.get(`fb-team-${uuid}`)?.sourceId ??
      byTeamUuid.get(uuid) ??
      (email ? byEmail.get(email) : undefined) ??
      null;
    if (!userId || userId === identity) return;
    if (!map.has(identity)) map.set(identity, userId);
  };

  try {
    for (const row of db
      .select({ sourceId: sourceRecords.sourceId, rawJson: sourceRecords.rawJson })
      .from(sourceRecords)
      .where(eq(sourceRecords.endpointId, "teamMembers"))
      .all()) {
      link(row.rawJson, row.sourceId);
    }
  } catch {
    // No source records yet.
  }
  try {
    for (const row of db
      .select({ sourceId: genericResources.sourceId, rawJson: genericResources.rawJson })
      .from(genericResources)
      .where(eq(genericResources.endpointId, "teamMembers"))
      .all()) {
      link(row.rawJson, row.sourceId);
    }
  } catch {
    // No generic resources yet.
  }
  return map;
}

/** The BosBooks user id for a time entry's identity, or the identity itself when it is already one. */
export function canonicalTeamMemberId(
  aliases: Map<string, string>,
  identity: string | null | undefined,
): string {
  if (identity === null || identity === undefined || identity === "") return "";
  const id = String(identity);
  return aliases.get(id) ?? id;
}

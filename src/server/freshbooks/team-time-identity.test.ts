/**
 * FreshBooks time entries of other team members carry that member's numeric identity_id, while the
 * imported member is stored as fb-team-<uuid>. The list, its member filter, and Time Entry Details
 * should still name and filter that member. Fictional data only.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { freshBooksEndpoints } from "../../shared/freshbooks-endpoints";
import { scopeOf } from "../ops/record-scope";
import type { OpContext } from "../ops/types";
import { isOwnTimeEntry } from "../services/record-scope";
import { freshbooksIdentityToUser } from "../repositories/freshbooks-team-identity";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => t?.close());

describe("FreshBooks team time entries", () => {
  it("asks FreshBooks for every team member's time entries", () => {
    const endpoint = freshBooksEndpoints.find((e) => e.id === "timeEntries");
    expect(endpoint?.query).toEqual({ team: true });
  });

  it("returns no identity mappings on an empty database before any import", async () => {
    t = createTestApp();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    expect(freshbooksIdentityToUser(t.db).size).toBe(0);
    const list = await t.request(
      "GET",
      "/api/time-entries/list?from=2026-11-01&to=2026-11-30&limit=500",
    );
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(list.json.data.rows).toEqual([]);
  });

  it("names imported team members' time from the stored FreshBooks identity id", async () => {
    t = createTestApp();
    const app = t;
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    app.sqlite
      .prepare(
        "INSERT INTO users (source_id, identity_uuid, first_name, last_name, email, setup_complete, raw_json) VALUES (?, ?, ?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-pat",
        "random-uuid",
        "Pat",
        "Example",
        "pat@example.com",
        JSON.stringify({
          id: "fb-team-tm-uuid-pat",
          freshbooks_team_member_uuid: "tm-uuid-pat",
          status: "Invited",
        }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO memberships (user_source_id, business_source_id, role, active, raw_json) VALUES (?, ?, ?, 1, ?)",
      )
      .run(
        "fb-team-tm-uuid-pat",
        "business",
        "employee",
        JSON.stringify({ sourceId: "fb-team-tm-uuid-pat", status: "Invited" }),
      );
    app.sqlite
      .prepare(
        "INSERT INTO source_exports (id, created_at, manifest_json) VALUES ('export-1', '2026-01-01', '{}')",
      )
      .run();
    const source = app.sqlite.prepare(
      "INSERT INTO source_records (id, export_id, endpoint_id, source_id, raw_json, imported_at) VALUES (?, 'export-1', 'teamMembers', ?, ?, '2026-01-01')",
    );
    source.run(
      "teamMembers:tm-uuid-pat",
      "tm-uuid-pat",
      JSON.stringify({
        uuid: "tm-uuid-pat",
        email: "pat@example.com",
        identity_id: 5151,
        first_name: "Pat",
        last_name: "Example",
      }),
    );
    source.run(
      "teamMembers:tm-uuid-lee",
      "tm-uuid-lee",
      JSON.stringify({ uuid: "tm-uuid-lee", email: "lee@example.com", identity_id: null }),
    );

    const insert = app.sqlite.prepare(
      "INSERT INTO time_entries (source_id, identity_source_id, started_at, local_started_at, duration, note, billable, billed, is_logged, active_timer, raw_json) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 1, 0, ?)",
    );
    insert.run(
      "te-pat",
      "5151",
      "2026-11-03T14:00:00Z",
      "2026-11-03T14:00:00",
      3600,
      "Pat work",
      JSON.stringify({ id: "te-pat", identity_id: 5151 }),
    );
    insert.run(
      "te-owner",
      "4242",
      "2026-11-04T14:00:00Z",
      "2026-11-04T14:00:00",
      1800,
      "Owner work",
      JSON.stringify({ id: "te-owner", identity_id: 4242 }),
    );

    const list = await app.request(
      "GET",
      "/api/time-entries/list?from=2026-11-01&to=2026-11-30&limit=500",
    );
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    const rows = list.json.data.rows as Array<{
      sourceId: string;
      identitySourceId: string;
      memberName: string | null;
      note: string;
    }>;
    const pat = rows.find((r) => r.sourceId === "te-pat");
    expect(pat).toMatchObject({
      identitySourceId: "fb-team-tm-uuid-pat",
      memberName: "Pat Example",
    });

    const filtered = await app.request(
      "GET",
      "/api/time-entries/list?from=2026-11-01&to=2026-11-30&limit=500&member=fb-team-tm-uuid-pat",
    );
    expect(filtered.status, JSON.stringify(filtered.json)).toBe(200);
    expect((filtered.json.data.rows as Array<{ sourceId: string }>).map((r) => r.sourceId)).toEqual(
      ["te-pat"],
    );

    const report = await app.request(
      "GET",
      "/api/reports/time-entry-details?start=2026-11-01&end=2026-11-30",
    );
    expect(report.status, JSON.stringify(report.json)).toBe(200);
    const lines = (report.json.rows as Array<{ kind: string; cells: unknown[] }>).filter(
      (r) => r.kind === "line",
    );
    expect(lines.map((r) => [r.cells[0], r.cells[4]])).toEqual(
      expect.arrayContaining([["Pat Example", "Pat work"]]),
    );

    const one = await app.request(
      "GET",
      "/api/reports/time-entry-details?start=2026-11-01&end=2026-11-30&teamMember=fb-team-tm-uuid-pat",
    );
    expect(
      (one.json.rows as Array<{ kind: string; cells: unknown[] }>)
        .filter((r) => r.kind === "line")
        .map((r) => r.cells[4]),
    ).toEqual(["Pat work"]);
    const memberScope = (userSourceId: string) =>
      scopeOf({
        db: app.db,
        sqlite: app.sqlite,
        session: {
          member: {
            userSourceId,
            role: "employee",
            assignedProjectIds: [],
            permissions: { capabilities: {}, modules: {} },
          },
        },
      } as unknown as OpContext);
    expect(isOwnTimeEntry(memberScope("fb-team-tm-uuid-pat"), { identitySourceId: "5151" })).toBe(
      true,
    );
    expect(isOwnTimeEntry(memberScope("fb-team-tm-uuid-pat"), { identitySourceId: "4242" })).toBe(
      false,
    );
    expect(isOwnTimeEntry(memberScope("another-user"), { identitySourceId: "5151" })).toBe(false);
  });
});

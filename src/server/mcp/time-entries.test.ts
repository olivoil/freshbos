/**
 * End-to-end tests for the MCP `update_time_entry` tool through `/api/mcp` against in-memory SQLite.
 * Covers field updates, project moves and rate resolution, partial updates, role/member permissions
 * and cross-business isolation, billed/invoiced entries, locked retainer periods, strict boundary
 * validation (no destructive/unsupported fields, strict types, conflicting duration inputs), and
 * unknown IDs.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { invoiceRetainerExcess } from "../recurring/retainers";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
type ToolResult = { isError?: boolean; content: Array<{ text: string }> };

let app: App;
let extraApps: App[] = [];
let ownerCookie = "";
let ownerToken = "";

async function mcpRpc(
  method: string,
  params: unknown,
  token = ownerToken,
  opts: { target?: App; path?: string; headers?: Record<string, string> } = {},
) {
  const target = opts.target ?? app;
  const res = await target.request(
    "POST",
    opts.path ?? "/api/mcp",
    { jsonrpc: "2.0", id: 1, method, params },
    { Cookie: "", Authorization: `Bearer ${token}`, ...opts.headers },
  );
  expect(res.status).toBe(200);
  return res.json.result;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  token = ownerToken,
  opts: { target?: App; path?: string; headers?: Record<string, string> } = {},
): Promise<ToolResult> {
  return (await mcpRpc("tools/call", { name, arguments: args }, token, opts)) as ToolResult;
}

function parseOk(result: ToolResult) {
  expect(result.isError, result.content[0]?.text).toBeUndefined();
  return JSON.parse(result.content[0].text);
}

async function api(method: string, path: string, body?: unknown, cookie = ownerCookie) {
  app.setCookie(cookie);
  return app.request(method, path, body);
}

const createClient = async (organization: string) =>
  (await api("POST", "/api/resources/clients", { organization })).json.data.sourceId as string;

const createProject = async (body: Record<string, unknown>) =>
  (await api("POST", "/api/resources/projects", body)).json.data.sourceId as string;

const createService = async (name: string, rate?: number) =>
  (await api("POST", "/api/resources/services", { name, ...(rate !== undefined ? { rate } : {}) }))
    .json.data.sourceId as string;

const createTask = async (name: string, rate?: number) =>
  (await api("POST", "/api/resources/tasks", { name, ...(rate !== undefined ? { rate } : {}) }))
    .json.data.sourceId as string;

const createEntry = async (data: Record<string, unknown>, token = ownerToken) =>
  parseOk(
    await callTool(
      "create_time_entry",
      {
        data: {
          duration: 3600,
          startedAt: "2026-06-01T09:00:00",
          note: "Work",
          billable: true,
          ...data,
        },
      },
      token,
    ),
  ).data;

const updateEntry = (sourceId: string, data: Record<string, unknown>, token = ownerToken) =>
  callTool("update_time_entry", { sourceId, data }, token);

const storedEntry = (sourceId: string, target = app) =>
  target.db
    .select()
    .from(schema.timeEntries)
    .where(eq(schema.timeEntries.sourceId, sourceId))
    .get();

async function inviteAndMintToken(
  role: "admin" | "manager" | "employee" | "contractor" | "accountant",
  opts: { email?: string; assignedProjectIds?: string[]; billableRate?: number } = {},
) {
  const email = opts.email ?? `${role}-${crypto.randomUUID()}@example.com`;
  const invited = await api("POST", "/api/team-members", {
    firstName: role[0].toUpperCase() + role.slice(1),
    lastName: "Tester",
    email,
    role,
    ...(opts.assignedProjectIds ? { assignedProjectIds: opts.assignedProjectIds } : {}),
    ...(opts.billableRate !== undefined ? { billableRate: opts.billableRate } : {}),
  });
  expect(invited.status, JSON.stringify(invited.json)).toBe(201);
  const resetToken = new URL(invited.json.inviteUrl).searchParams.get("reset")!;

  app.setCookie("");
  const accepted = await app.request("POST", "/api/auth/reset-password", {
    token: resetToken,
    password: `pw-${crypto.randomUUID()}`,
  });
  expect(accepted.status).toBe(200);
  const cookie = app.getCookie();

  const tokenRes = await api("POST", "/api/auth/tokens", { name: `${role} MCP` }, cookie);
  expect(tokenRes.status).toBe(201);
  return {
    userId: invited.json.data.userSourceId as string,
    teamId: invited.json.data.sourceId as string,
    cookie,
    token: tokenRes.json.token as string,
  };
}

beforeEach(async () => {
  extraApps = [];
  app = createTestApp();
  const setup = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(setup.status).toBe(200);
  ownerCookie = app.getCookie();
  ownerToken = (await api("POST", "/api/auth/tokens", { name: "Owner MCP" })).json.token;
});

afterEach(() => {
  for (const extra of extraApps) extra.close();
  app.close();
});

describe("MCP update_time_entry", () => {
  it("is advertised in tools/list for writable time-tracking roles and hidden from read-only tokens and accountants", async () => {
    const ownerTools = (await mcpRpc("tools/list", {})).tools as Array<{
      name: string;
      annotations: { readOnlyHint: boolean; destructiveHint: boolean };
      inputSchema: {
        properties: {
          data: {
            additionalProperties?: boolean;
            minProperties?: number;
            properties?: Record<string, unknown>;
          };
        };
      };
    }>;
    const tool = ownerTools.find((t) => t.name === "update_time_entry");
    expect(tool).toBeTruthy();
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tool?.inputSchema.properties.data.additionalProperties).toBe(false);
    expect(tool?.inputSchema.properties.data.minProperties).toBe(1);

    const roToken = (await api("POST", "/api/auth/tokens", { name: "RO", readOnly: true })).json
      .token as string;
    const roNames = (
      (await mcpRpc("tools/list", {}, roToken)).tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(roNames).not.toContain("update_time_entry");

    const roAttempt = await updateEntry("1", { note: "Blocked" }, roToken);
    expect(roAttempt.isError).toBe(true);
    expect(roAttempt.content[0].text).toMatch(/read-only/i);

    const accountant = await inviteAndMintToken("accountant");
    const accNames = (
      (await mcpRpc("tools/list", {}, accountant.token)).tools as Array<{ name: string }>
    ).map((t) => t.name);
    expect(accNames).not.toContain("update_time_entry");

    const accAttempt = await updateEntry("1", { note: "Blocked" }, accountant.token);
    expect(accAttempt.isError).toBe(true);
    expect(accAttempt.content[0].text).toMatch(/Time Tracking/i);
  });

  it("updates every editable field and clears nullable references with null", async () => {
    const clientA = await createClient("Acme Inc.");
    const clientB = await createClient("Globex Ltd.");
    const projectA = await createProject({ title: "Website", clientSourceId: clientA, rate: 120 });
    const projectB = await createProject({
      title: "Mobile App",
      clientSourceId: clientB,
      rate: 160,
    });
    const service = await createService("Engineering", 140);
    const task = await createTask("Backend API", 110);

    const created = await createEntry({
      projectSourceId: projectA,
      startedAt: "2026-04-10T09:00:00",
      note: "Initial work",
    });

    // Update project (auto-updates client to projectB's client), service, task, date, duration, note, billable.
    const updated = parseOk(
      await updateEntry(created.sourceId, {
        projectSourceId: projectB,
        serviceSourceId: service,
        taskSourceId: task,
        date: "2026-04-15",
        duration: 5400,
        note: "Moved and updated",
        billable: false,
      }),
    ).data;

    expect(updated).toMatchObject({
      sourceId: created.sourceId,
      projectSourceId: projectB,
      clientSourceId: clientB,
      serviceSourceId: service,
      taskSourceId: task,
      duration: 5400,
      note: "Moved and updated",
      billable: false,
    });
    expect(String(updated.localStartedAt)).toBe("2026-04-15T09:00:00");

    // Update using startTime + endTime + date, and hours.
    const bySpan = parseOk(
      await updateEntry(created.sourceId, {
        date: "2026-04-16",
        startTime: "10:00",
        endTime: "12:30",
        billable: true,
      }),
    ).data;
    expect(bySpan.duration).toBe(9000);
    expect(String(bySpan.localStartedAt)).toBe("2026-04-16T10:00:00");
    expect(bySpan.billable).toBe(true);

    const byHours = parseOk(await updateEntry(created.sourceId, { hours: 1.5 })).data;
    expect(byHours.duration).toBe(5400);

    // Clear project, service, task, and update standalone client.
    const clearedProject = parseOk(
      await updateEntry(created.sourceId, {
        projectSourceId: null,
        clientSourceId: clientA,
        serviceSourceId: null,
        taskSourceId: null,
      }),
    ).data;
    expect(clearedProject).toMatchObject({
      projectSourceId: null,
      clientSourceId: clientA,
      serviceSourceId: null,
      taskSourceId: null,
    });

    // Clear standalone client with null.
    const clearedClient = parseOk(
      await updateEntry(created.sourceId, { clientSourceId: null }),
    ).data;
    expect(clearedClient.clientSourceId).toBeNull();
  });

  it("performs partial updates leaving omitted fields untouched", async () => {
    const client = await createClient("Acme Inc.");
    const project = await createProject({
      title: "Design System",
      clientSourceId: client,
      rate: 125,
    });
    const service = await createService("Design", 100);
    const task = await createTask("Icons", 90);

    const created = await createEntry({
      projectSourceId: project,
      serviceSourceId: service,
      taskSourceId: task,
      startedAt: "2026-05-05T10:30:00",
      note: "Original note",
    });

    const updated = parseOk(await updateEntry(created.sourceId, { note: "Refined note" })).data;
    expect(updated).toMatchObject({
      sourceId: created.sourceId,
      projectSourceId: project,
      clientSourceId: client,
      serviceSourceId: service,
      taskSourceId: task,
      duration: 3600,
      startedAt: created.startedAt,
      localStartedAt: created.localStartedAt,
      billable: true,
      note: "Refined note",
    });
  });

  it("moves an entry to another project, updates project totals, and applies the destination project's rate rule", async () => {
    await api("PUT", "/api/settings/time-tracking", { defaultHourlyRate: 75 });
    const clientA = await createClient("Acme Inc.");
    const clientB = await createClient("Globex Ltd.");
    const service = await createService("Design", 110);

    const projectA = await createProject({
      title: "Old Project",
      clientSourceId: clientA,
      billingMethod: "project_rate",
      rate: 100,
    });
    const projectB = await createProject({
      title: "New Project",
      clientSourceId: clientB,
      billingMethod: "project_rate",
      rate: 175,
    });
    const serviceRateProject = await createProject({
      title: "Service Priced",
      clientSourceId: clientB,
      billingMethod: "service_rate",
      rate: 999,
    });
    const defaultRateProject = await createProject({
      title: "Default Priced",
      clientSourceId: clientB,
      billingMethod: "project_rate",
    });

    const entry = await createEntry({
      projectSourceId: projectA,
      serviceSourceId: service,
      duration: 7200, // 2 hours
      note: "Architecture",
    });

    const previewOf = async () =>
      parseOk(
        await callTool("generate_invoice_from_time", {
          timeEntryIds: [entry.sourceId],
          preview: true,
        }),
      ).preview;

    // Preview on projectA: 2 h * $100 = $200.
    const beforePreview = await previewOf();
    expect(beforePreview.total).toBe(200);
    expect(Number(beforePreview.lines[0].unitCost)).toBe(100);

    // Move to projectB (project_rate = $175): client switches to clientB, totals recompute, rate becomes $175.
    const moved = parseOk(await updateEntry(entry.sourceId, { projectSourceId: projectB })).data;
    expect(moved.projectSourceId).toBe(projectB);
    expect(moved.clientSourceId).toBe(clientB);

    const projA = (await api("GET", `/api/resources/projects/${projectA}`)).json.data;
    const projB = (await api("GET", `/api/resources/projects/${projectB}`)).json.data;
    expect(projA.loggedDuration).toBe(0);
    expect(projB.loggedDuration).toBe(7200);

    const afterPreview = await previewOf();
    expect(afterPreview.total).toBe(350);
    expect(Number(afterPreview.lines[0].unitCost)).toBe(175);

    // Move to a service_rate project: uses service's $110/h rate (2 h * $110 = $220).
    parseOk(await updateEntry(entry.sourceId, { projectSourceId: serviceRateProject }));
    const servicePreview = await previewOf();
    expect(servicePreview.total).toBe(220);
    expect(Number(servicePreview.lines[0].unitCost)).toBe(110);

    // Move to a project with no rate and clear service: falls back to business default ($75/h -> $150).
    parseOk(
      await updateEntry(entry.sourceId, {
        projectSourceId: defaultRateProject,
        serviceSourceId: null,
      }),
    );
    const fallbackPreview = await previewOf();
    expect(fallbackPreview.total).toBe(150);
    expect(Number(fallbackPreview.lines[0].unitCost)).toBe(75);
  });

  it("enforces member permissions across employee, contractor, manager, admin, and owner roles", async () => {
    const client = await createClient("Acme Inc.");
    const assignedProject = await createProject({
      title: "Assigned Work",
      clientSourceId: client,
      rate: 100,
    });
    const otherProject = await createProject({
      title: "Secret Project",
      clientSourceId: client,
      rate: 100,
    });

    const employee = await inviteAndMintToken("employee", {
      assignedProjectIds: [assignedProject],
    });
    const employee2 = await inviteAndMintToken("employee", {
      assignedProjectIds: [assignedProject],
    });
    const contractor = await inviteAndMintToken("contractor", {
      assignedProjectIds: [assignedProject],
    });
    const manager = await inviteAndMintToken("manager");
    const admin = await inviteAndMintToken("admin");

    const ownerEntry = await createEntry({
      projectSourceId: assignedProject,
      note: "Owner work",
    });
    const employeeEntry = await createEntry(
      { projectSourceId: assignedProject, duration: 1800, note: "Employee work" },
      employee.token,
    );
    const contractorEntry = await createEntry(
      { projectSourceId: assignedProject, duration: 1800, note: "Contractor work" },
      contractor.token,
    );

    // Employee and contractor cannot edit someone else's entry (404 to avoid leaking IDs).
    for (const member of [employee, contractor]) {
      const denied = await updateEntry(ownerEntry.sourceId, { note: "Tampered" }, member.token);
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toMatch(/Not found/i);
    }

    // Employee and contractor CAN edit their own entries on an assigned project.
    const ownEmployeeEdit = parseOk(
      await updateEntry(employeeEntry.sourceId, { note: "Employee edited own" }, employee.token),
    ).data;
    expect(ownEmployeeEdit.note).toBe("Employee edited own");

    const ownContractorEdit = parseOk(
      await updateEntry(
        contractorEntry.sourceId,
        { note: "Contractor edited own", duration: 2400 },
        contractor.token,
      ),
    ).data;
    expect(ownContractorEdit).toMatchObject({ note: "Contractor edited own", duration: 2400 });

    // Employee and contractor CANNOT move their entry to an unassigned project or reassign it.
    for (const [member, entryId] of [
      [employee, employeeEntry.sourceId],
      [contractor, contractorEntry.sourceId],
    ] as const) {
      const unassignedMove = await updateEntry(
        entryId,
        { projectSourceId: otherProject },
        member.token,
      );
      expect(unassignedMove.isError).toBe(true);
      expect(unassignedMove.content[0].text).toMatch(/assigned/i);

      const reassign = await updateEntry(entryId, { identitySourceId: admin.userId }, member.token);
      expect(reassign.isError).toBe(true);
      expect(reassign.content[0].text).toMatch(/only log your own time/i);
    }

    // Manager CAN edit another team member's entry and reassign it to another active team member.
    const managerEdit = parseOk(
      await updateEntry(
        employeeEntry.sourceId,
        {
          projectSourceId: otherProject,
          identitySourceId: employee2.userId,
          note: "Reassigned by manager",
        },
        manager.token,
      ),
    ).data;
    expect(managerEdit).toMatchObject({
      projectSourceId: otherProject,
      identitySourceId: employee2.userId,
      note: "Reassigned by manager",
    });

    // Admin CAN also edit and reassign another team member's entry.
    const adminEdit = parseOk(
      await updateEntry(
        employeeEntry.sourceId,
        { identitySourceId: employee.userId, note: "Moved by admin" },
        admin.token,
      ),
    ).data;
    expect(adminEdit).toMatchObject({
      identitySourceId: employee.userId,
      note: "Moved by admin",
    });

    // Reassigning an entry to a contractor is refused (contractors log their own time).
    const toContractor = await updateEntry(
      employeeEntry.sourceId,
      { identitySourceId: contractor.userId },
      manager.token,
    );
    expect(toContractor.isError).toBe(true);
    expect(toContractor.content[0].text).toMatch(/Contractors log their own time/i);
  });

  it("enforces cross-business isolation for update_time_entry", async () => {
    const globex = createSecondBusiness(app, "Globex Ltd.");
    extraApps.push(globex);
    const globexSetup = await globex.request("POST", "/api/setup", {
      business: { ...TEST_BUSINESS, name: "Globex Ltd." },
      owner: { ...TEST_OWNER, email: "owner@globex.example.com" },
    });
    expect(globexSetup.status).toBe(200);
    const globexToken = (await globex.request("POST", "/api/auth/tokens", { name: "Globex MCP" }))
      .json.token as string;

    // Create a time entry in Globex only.
    const globexEntry = parseOk(
      await callTool(
        "create_time_entry",
        { data: { duration: 3600, startedAt: "2026-06-15T09:00:00", note: "Globex only" } },
        globexToken,
        { target: globex, path: `/api/mcp/${globex.businessId}` },
      ),
    ).data;

    // Business A's PAT is rejected (403) at Business B's MCP endpoint.
    const directCross = await app.request(
      "POST",
      `/api/mcp/${globex.businessId}`,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "update_time_entry",
          arguments: { sourceId: globexEntry.sourceId, data: { note: "Crossed" } },
        },
      },
      { Cookie: "", Authorization: `Bearer ${ownerToken}` },
    );
    expect(directCross.status).toBe(403);

    // Passing X-BosBooks-Business on /api/mcp stays scoped to Business A and cannot touch Globex's entry.
    const headerCross = await callTool(
      "update_time_entry",
      { sourceId: globexEntry.sourceId, data: { note: "Crossed via header" } },
      ownerToken,
      { headers: { "X-BosBooks-Business": globex.businessId! } },
    );
    expect(headerCross.isError).toBe(true);
    expect(headerCross.content[0].text).toMatch(/Not found/i);

    expect(storedEntry(globexEntry.sourceId, globex)?.note).toBe("Globex only");
  });

  it("enforces billed locks strictly: invoiced entries allow only note/service (no same-day time or retainer changes) and manually billed entries refuse all edits", async () => {
    const client = await createClient("Acme Inc.");
    const projectA = await createProject({ title: "Alpha", clientSourceId: client, rate: 100 });
    const projectB = await createProject({ title: "Beta", clientSourceId: client, rate: 150 });
    const service = await createService("Consulting");

    const invoicedEntry = await createEntry({
      projectSourceId: projectA,
      startedAt: "2026-07-01T09:00:00",
      note: "Sprint work",
    });

    parseOk(
      await callTool("generate_invoice_from_time", {
        timeEntryIds: [invoicedEntry.sourceId],
      }),
    );

    // Refuses project, duration, date, same-day timestamp, startTime/endTime, billable, and applyToRetainer changes.
    for (const [label, data] of [
      ["project", { projectSourceId: projectB }],
      ["duration", { duration: 7200 }],
      ["hours", { hours: 2 }],
      ["date", { date: "2026-07-02" }],
      ["same-day startedAt", { startedAt: "2026-07-01T14:30:00" }],
      ["same-day startTime/endTime", { startTime: "14:00", endTime: "15:00" }],
      ["billable", { billable: false }],
      ["applyToRetainer false", { applyToRetainer: false }],
      ["applyToRetainer true", { applyToRetainer: true }],
    ] as const) {
      const res = await updateEntry(invoicedEntry.sourceId, { ...data });
      expect(res.isError, label).toBe(true);
      expect(res.content[0].text, label).toMatch(
        /billed on invoice .* only note and serviceSourceId/i,
      );
    }

    // Verify timestamp and rawJson apply_to_retainer were never mutated.
    const beforeNote = storedEntry(invoicedEntry.sourceId)!;
    expect(String(beforeNote.localStartedAt)).toBe("2026-07-01T09:00:00");
    expect((beforeNote.rawJson as Record<string, unknown>).apply_to_retainer).toBeUndefined();

    // Note and service remain editable on an invoiced entry, matching the web UI.
    const noteAndService = parseOk(
      await updateEntry(invoicedEntry.sourceId, {
        note: "Clarified description",
        serviceSourceId: service,
      }),
    ).data;
    expect(noteAndService).toMatchObject({
      note: "Clarified description",
      serviceSourceId: service,
      projectSourceId: projectA,
      duration: 3600,
    });

    // Manually marked billed entry refuses ALL edits (including note-only), matching the web UI.
    const handBilled = await createEntry({
      projectSourceId: projectA,
      duration: 1800,
      startedAt: "2026-07-03T10:00:00",
      note: "Manual",
    });
    expect(
      (
        await api(
          "POST",
          `/api/resources/timeEntries/${handBilled.sourceId}/actions/mark_billed`,
          {},
        )
      ).status,
    ).toBe(200);

    for (const [label, data] of [
      ["project", { projectSourceId: projectB }],
      ["note-only", { note: "Should be refused" }],
      ["service-only", { serviceSourceId: service }],
    ] as const) {
      const res = await updateEntry(handBilled.sourceId, { ...data });
      expect(res.isError, label).toBe(true);
      expect(res.content[0].text, label).toMatch(/marked billed.*Mark it unbilled first/i);
    }
    expect(storedEntry(handBilled.sourceId)?.note).toBe("Manual");

    // An employee cannot probe whether the owner's billed entry is billed: still gets Not found.
    const employee = await inviteAndMintToken("employee", { assignedProjectIds: [projectA] });
    const probed = await updateEntry(handBilled.sourceId, { note: "Probe" }, employee.token);
    expect(probed.isError).toBe(true);
    expect(probed.content[0].text).toMatch(/Not found/i);
  });

  it("refuses editing locked fields (including same-day timestamps and retainer flag) in a locked retainer period", async () => {
    const client = await createClient("Retainer Co.");
    const retainer = (
      await api("POST", "/api/resources/retainers", {
        clientSourceId: client,
        startDate: "2026-03-01",
        frequency: "Monthly",
        monthlyHours: 2,
        excessRate: 150,
        amount: 300,
      })
    ).json.data;
    const projectA = await createProject({
      title: "Retainer Project",
      clientSourceId: client,
      retainerId: retainer.sourceId,
      rate: 100,
    });
    const projectB = await createProject({
      title: "Other Project",
      clientSourceId: client,
      rate: 120,
    });

    const entry = await createEntry({
      projectSourceId: projectA,
      duration: 2.5 * 3600,
      startedAt: "2026-03-10T09:00:00",
      note: "Retainer work",
    });
    expect(entry.retainerId).toBe(retainer.sourceId);
    expect(entry.billed).toBe(true);

    // Ordinary retainer time (before its period's excess hours are invoiced) remains editable even
    // though billed is true.
    const editedBeforeExcess = parseOk(
      await updateEntry(entry.sourceId, { duration: 3 * 3600 }),
    ).data;
    expect(editedBeforeExcess).toMatchObject({
      duration: 3 * 3600,
      retainerId: retainer.sourceId,
      billed: true,
    });

    const excess = invoiceRetainerExcess(
      app.db,
      retainer.sourceId,
      { periodStart: "2026-03-01" },
      "2026-04-02",
    );
    expect(excess.ok).toBe(true);

    for (const [label, data] of [
      ["project", { projectSourceId: projectB }],
      ["duration", { duration: 4 * 3600 }],
      ["date", { date: "2026-03-12" }],
      ["same-day startedAt", { startedAt: "2026-03-10T15:00:00" }],
      ["billable", { billable: false }],
      ["applyToRetainer false", { applyToRetainer: false }],
      ["applyToRetainer true", { applyToRetainer: true }],
    ] as const) {
      const res = await updateEntry(entry.sourceId, { ...data });
      expect(res.isError, label).toBe(true);
      expect(res.content[0].text, label).toMatch(/retainer period has its excess hours billed/i);
    }

    const noteOk = parseOk(
      await updateEntry(entry.sourceId, { note: "Retainer note updated" }),
    ).data;
    expect(noteOk.note).toBe("Retainer note updated");

    const row = storedEntry(entry.sourceId)!;
    expect(row.projectSourceId).toBe(projectA);
    expect(row.duration).toBe(3 * 3600);
    expect(String(row.localStartedAt)).toBe("2026-03-10T09:00:00");
  });

  it("rejects unsupported/destructive fields (including visibilityState) and malformed or conflicting arguments without modifying the entry", async () => {
    const client = await createClient("Acme Inc.");
    const archivedProject = await createProject({
      title: "Archived Project",
      clientSourceId: client,
    });
    await api("PUT", `/api/resources/projects/${archivedProject}`, { visibilityState: 2 });

    const entry = await createEntry({
      startedAt: "2026-08-01T10:00:00",
      note: "Valid entry",
    });

    // Unknown sourceId.
    const unknown = await updateEntry("999999", { note: "Nope" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/Not found/i);

    // Missing sourceId or missing/non-object data.
    const missingId = await callTool("update_time_entry", { data: { note: "Nope" } });
    expect(missingId.isError).toBe(true);
    expect(missingId.content[0].text).toMatch(/sourceId is required/i);

    const missingData = await callTool("update_time_entry", { sourceId: entry.sourceId });
    expect(missingData.isError).toBe(true);
    expect(missingData.content[0].text).toMatch(/data must be a JSON object/i);

    // Empty data object is rejected without triggering a write or update event.
    const updateEventsBefore = app.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM app_events WHERE type = 'timeEntries.update' AND json_extract(payload_json, '$.sourceId') = ?",
      )
      .get(entry.sourceId) as { n: number };
    const emptyData = await updateEntry(entry.sourceId, {});
    expect(emptyData.isError).toBe(true);
    expect(emptyData.content[0].text).toMatch(/Provide at least one field to update/i);
    const updateEventsAfter = app.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM app_events WHERE type = 'timeEntries.update' AND json_extract(payload_json, '$.sourceId') = ?",
      )
      .get(entry.sourceId) as { n: number };
    expect(updateEventsAfter.n).toBe(updateEventsBefore.n);

    // Unsupported/destructive fields are rejected and never delete or mutate the entry.
    for (const [label, data] of [
      ["visibilityState delete attempt", { visibilityState: 1 }],
      ["visibility_state delete attempt", { visibility_state: 1 }],
      ["vis_state delete attempt", { vis_state: 1 }],
      ["billed flag", { billed: true }],
      ["invoiceSourceId", { invoiceSourceId: "123" }],
      ["activeTimer", { activeTimer: true }],
      ["isLogged", { isLogged: false }],
      ["wrapped time_entry", { time_entry: { note: "wrapped" } }],
      ["arbitrary unknown key", { unknownField: "x" }],
    ] as const) {
      const res = await updateEntry(entry.sourceId, { ...data });
      expect(res.isError, label).toBe(true);
      expect(res.content[0].text, label).toMatch(/Unsupported field/i);
    }

    // Strict runtime type checks, conflicting duration/date inputs, and domain validation.
    const invalidCases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["string billable", { billable: "false" }, /billable must be a boolean/i],
      ["number billable", { billable: 0 }, /billable must be a boolean/i],
      ["string applyToRetainer", { applyToRetainer: "true" }, /applyToRetainer must be a boolean/i],
      ["non-string note", { note: 123 }, /note must be a string/i],
      ["empty projectSourceId", { projectSourceId: "" }, /non-empty string or null/i],
      ["numeric projectSourceId", { projectSourceId: 42 }, /non-empty string or null/i],
      ["fractional duration", { duration: 1.5 }, /non-negative integer/i],
      ["negative duration", { duration: -60 }, /non-negative integer/i],
      ["string duration", { duration: "3600" }, /non-negative integer/i],
      ["negative hours", { hours: -1 }, /non-negative number/i],
      ["string hours", { hours: "two" }, /non-negative number/i],
      ["startTime without endTime", { startTime: "09:00" }, /both be provided together/i],
      ["endTime without startTime", { endTime: "10:00" }, /both be provided together/i],
      ["duration + hours", { duration: 3600, hours: 1 }, /only one of duration, hours/i],
      [
        "duration + startTime/endTime",
        { duration: 3600, startTime: "09:00", endTime: "10:00" },
        /only one of duration, hours/i,
      ],
      [
        "hours + startTime/endTime",
        { hours: 1, startTime: "09:00", endTime: "10:00" },
        /only one of duration, hours/i,
      ],
      [
        "startedAt + startTime/endTime",
        { startedAt: "2026-08-01T09:00:00", startTime: "09:00", endTime: "10:00" },
        /Use date .* not startedAt/i,
      ],
      [
        "date + startedAt",
        { date: "2026-08-01", startedAt: "2026-08-02T09:00:00" },
        /either date or startedAt/i,
      ],
      ["bad date format", { startedAt: "12/18/2026" }, /YYYY-MM-DD/i],
      ["timestamp passed as date", { date: "2026-08-05T00:00:00" }, /date must be YYYY-MM-DD/i],
      [
        "ISO UTC timestamp passed as date",
        { date: "2026-08-05T14:30:00Z" },
        /date must be YYYY-MM-DD/i,
      ],
      [
        "timestamp passed as date with startTime/endTime",
        { date: "2026-08-05T14:30:00", startTime: "09:00", endTime: "10:00" },
        /date must be YYYY-MM-DD/i,
      ],
      ["non-existent calendar date", { date: "2026-02-30" }, /not a real date|isn't a real date/i],
      ["end before start", { startTime: "14:00", endTime: "12:00" }, /end time must be after/i],
      ["unknown project", { projectSourceId: "no-such-project" }, /Project not found/i],
      ["archived project", { projectSourceId: archivedProject }, /archived/i],
    ];

    for (const [label, data, pattern] of invalidCases) {
      const res = await updateEntry(entry.sourceId, data);
      expect(res.isError, label).toBe(true);
      expect(res.content[0].text, label).toMatch(pattern);
    }

    // Entry still exists and remains completely untouched after all invalid/destructive calls.
    const stored = storedEntry(entry.sourceId);
    expect(stored).toMatchObject({
      duration: 3600,
      note: "Valid entry",
      billable: true,
      projectSourceId: null,
      localStartedAt: "2026-08-01T10:00:00",
    });
  });
});

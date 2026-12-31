// #566: Spending groups by parent category and links to its expenses; #567: the dashboard layout is
// kept per member on the server. Fictional data only.
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { resolveMemberPermissions } from "./services/auth-service";
import type { RoleName } from "./services/auth-service";
import { checkApiEndpointPermission } from "../shared/api-permissions";
import { spendingCategoryFilter } from "../shared/expense-list";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300)
    throw Error(method + " " + path + " " + r.status + " " + r.json.error);
  return r.json.data ?? r.json;
}

describe("Spending by parent category (#566)", () => {
  it("rolls sub-categories into their parent and the Expenses list follows the link", async () => {
    const travel = await api("POST", "resources/expenseCategories", { category: "Travel Test" });
    const flights = await api("POST", "resources/expenseCategories", {
      category: "Flights Test",
      parentSourceId: travel.sourceId,
    });
    const year = (await api("GET", "dashboard/widgets")).years[0];
    const date = `${year}-06-01`;
    const spend = (categorySourceId: string, amount: string) =>
      api("POST", "resources/expenses", { vendor: "Example Air", date, amount, categorySourceId });
    await spend(travel.sourceId, "40.00");
    await spend(flights.sourceId, "60.00");
    const archived = await spend(flights.sourceId, "5.00");
    await api("PUT", `expenses/${archived.sourceId}`, { visibilityState: 2 });

    const w = await api("GET", `dashboard/widgets?spendingPeriod=${year}`);
    expect(w.spending.categories).toEqual([
      { id: travel.sourceId, name: "Travel Test", amount: 105 },
    ]);
    const summary = await api("GET", `dashboard?year=${year}`);
    expect(summary.spendingByCategory).toEqual([
      expect.objectContaining({ categoryId: travel.sourceId, categoryName: "Travel Test" }),
    ]);

    // The row's link: the parent's expenses, its sub-categories' and archived ones included.
    const page = (q: string) => api("GET", `expenses/page?all=1&${q}`);
    const linked = await page(
      `category=Travel%20Test&archived=include&dateFrom=${year}-01-01&dateTo=${year}-12-31`,
    );
    expect(linked.total).toBe(3);
    expect((await page("category=Travel%20Test")).total).toBe(2);
    expect((await page("category=Flights%20Test")).total).toBe(1);
  });
});

describe("Spending links with same-named categories (#1588)", () => {
  it("lists only each slice's own expenses when a COGS and an Operating category share a name", async () => {
    const cat = (body: object) => api("POST", "resources/expenseCategories", body);
    const cogs = await cat({ category: "Example Freight", isCogs: true });
    const op = await cat({ category: "Example Freight" });
    const cogsSub = await cat({
      category: "Example Parts",
      parentSourceId: cogs.sourceId,
      isCogs: true,
    });
    const year = (await api("GET", "dashboard/widgets")).years[0];
    const date = `${year}-06-01`;
    const spend = (vendor: string, amount: string, categorySourceId?: string) =>
      api("POST", "resources/expenses", { vendor, date, amount, categorySourceId });
    await spend("Example Mill", "40.00", cogs.sourceId);
    await spend("Example Bolts", "15.00", cogsSub.sourceId);
    await spend("Example Paper Co.", "25.00", op.sourceId);
    await spend("Example Diner", "12.00");

    const w = await api("GET", `dashboard/widgets?spendingPeriod=${year}`);
    const slices: Array<{ id: string; name: string; amount: number }> = w.spending.categories;
    expect(slices).toEqual(
      expect.arrayContaining([
        { id: cogs.sourceId, name: "Example Freight", amount: 55 },
        { id: op.sourceId, name: "Example Freight", amount: 25 },
        { id: "", name: "Uncategorized Expenses", amount: 12 },
      ]),
    );

    // Each slice's link, as the Spending card builds it, lists that slice's expenses only.
    const listed = async (id: string) => {
      const qs = new URLSearchParams({
        all: "1",
        category: spendingCategoryFilter(id),
        archived: "include",
        dateFrom: `${year}-01-01`,
        dateTo: `${year}-12-31`,
      });
      const page = await api("GET", `expenses/page?${qs}`);
      const rows: Array<{ vendor: string; amount: string }> = page.rows;
      return {
        vendors: rows.map((r) => r.vendor).sort(),
        total: rows.reduce((sum, r) => sum + Number(r.amount), 0),
      };
    };
    expect(await listed(cogs.sourceId)).toEqual({
      vendors: ["Example Bolts", "Example Mill"],
      total: 55,
    });
    expect(await listed(op.sourceId)).toEqual({ vendors: ["Example Paper Co."], total: 25 });
    expect(await listed("")).toEqual({ vendors: ["Example Diner"], total: 12 });
  });
});

describe("dashboard layout (#567)", () => {
  it("is saved on the server, per member, and Reset to Default forgets it", async () => {
    const saved = async () => (await app.request("GET", "/api/dashboard/layout")).json.data;
    expect(await saved()).toBeNull();
    const layout = { order: ["spending", "outstanding", "pl"], hidden: ["bank", "bank"] };
    expect(await api("PUT", "dashboard/layout", layout)).toEqual({
      order: ["spending", "outstanding", "pl"],
      hidden: ["bank"],
    });
    expect(await api("GET", "dashboard/layout")).toEqual({
      order: ["spending", "outstanding", "pl"],
      hidden: ["bank"],
    });
    const bad = await app.request("PUT", "/api/dashboard/layout", { order: ["<b>"], hidden: [] });
    expect(bad.status).toBe(400);
    await api("DELETE", "dashboard/layout");
    expect(await saved()).toBeNull();
  });

  it("is every member's own to read and change, whatever their role", () => {
    const allowed = (role: RoleName, method: string) =>
      checkApiEndpointPermission(method, "/api/dashboard/layout", {
        ...resolveMemberPermissions(role, undefined),
        role,
      }).allowed;
    for (const role of ["admin", "manager", "employee", "contractor"] as RoleName[])
      for (const method of ["GET", "PUT", "DELETE"]) expect(allowed(role, method)).toBe(true);
  });
});

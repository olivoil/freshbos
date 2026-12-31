/**
 * Expense Report drill-down (#1586): a Cost of Goods Sold category and an Operating Expenses one
 * can share a name. Each report row links to the expense list filtered by that category's id, so
 * the list shows only its own expenses and adds up to the report's figure.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_OWNER } from "./test-utils";
import { runReport } from "./repositories/reports";
import type { ReportRow } from "./repositories/reports";

let app: ReturnType<typeof createTestApp>;
beforeEach(async () => {
  app = createTestApp();
  await api("POST", "setup", {
    business: { name: "Acme Inc.", country: "US", currency: "USD", timezone: "UTC" },
    owner: TEST_OWNER,
  });
});
afterEach(() => app.close());

async function api(method: string, path: string, body?: unknown) {
  const r = await app.request(method, "/api/" + path, body);
  if (r.status < 200 || r.status >= 300) throw Error(path + " " + r.status + " " + r.json.error);
  return r.json.data;
}
const add = (kind: string, body: unknown) => api("POST", "resources/" + kind, body);
const range = { start: "2026-03-01", end: "2026-04-30", currency: "USD" };

/** The expense list a report link opens: its URL params as the list page sends them. */
async function listFor(href: string): Promise<Array<{ vendor: string; amount: string | null }>> {
  const url = new URL(href, "https://example.com");
  expect(url.pathname).toBe("/expenses");
  const qs = new URLSearchParams({ view: "active", all: "1" });
  const rename: Record<string, string> = { from: "dateFrom", to: "dateTo" };
  for (const [k, v] of url.searchParams) qs.set(rename[k] ?? k, v);
  const page = await api("GET", `expenses/page?${qs}`);
  return page.rows;
}
const total = (rows: Array<{ amount: string | null }>) =>
  Math.round(rows.reduce((s, r) => s + Number(r.amount ?? 0), 0) * 100) / 100;
const vendors = (rows: Array<{ vendor: string }>) => rows.map((r) => r.vendor).sort();

async function books() {
  const cogsOther = await add("expenseCategories", { category: "Example Freight", isCogs: true });
  const opOther = await add("expenseCategories", { category: "Example Freight" });
  const cogsParts = await add("expenseCategories", {
    category: "Example Parts",
    parentSourceId: cogsOther.sourceId,
    isCogs: true,
  });
  const opParts = await add("expenseCategories", {
    category: "Example Parts",
    parentSourceId: opOther.sourceId,
  });
  const expense = (vendor: string, date: string, amount: number, categorySourceId: string) =>
    add("expenses", { vendor, currencyCode: "USD", date, amount, categorySourceId });
  await expense("Example Mill", "2026-03-04", 40, cogsOther.sourceId);
  await expense("Example Bolts", "2026-04-08", 15, cogsParts.sourceId);
  await expense("Example Paper Co.", "2026-03-20", 25, opOther.sourceId);
  await expense("Example Print Shop", "2026-04-02", 70, opParts.sourceId);
  await expense("Example Courier", "2026-04-12", 5, opParts.sourceId);
  return { cogsOther, opOther, cogsParts, opParts };
}

/** The clickable row with this label in the section that starts with `section`. */
function rowIn(rows: ReportRow[], section: string, label: string): ReportRow {
  const start = rows.findIndex((r) => r.label === section && r.kind === "section");
  const end = rows.findIndex((r, i) => i > start && r.kind === "subtotal");
  const row = rows.slice(start, end).find((r) => r.label === label && r.clickable);
  expect(row, `${section} › ${label}`).toBeDefined();
  return row!;
}

describe("Expense Report drill-down with same-named categories (#1586)", () => {
  it("lists only the category's own expenses, matching the report's totals", async () => {
    const { cogsOther, opOther, cogsParts, opParts } = await books();
    const r = runReport(app.db, "expense-report", range);

    const cogs = rowIn(r.rows, "Cost of Goods Sold", "Example Freight");
    const op = rowIn(r.rows, "Operating Expenses", "Example Freight");
    expect(cogs.cells).toEqual([40, 15, 55]);
    expect(op.cells).toEqual([25, 75, 100]);
    expect(cogs.href).toContain(`category=${cogsOther.sourceId}&`);
    expect(op.href).toContain(`category=${opOther.sourceId}&`);

    // A parent row includes its sub-categories, but only its own.
    const cogsList = await listFor(cogs.href!);
    expect(vendors(cogsList)).toEqual(["Example Bolts", "Example Mill"]);
    expect(total(cogsList)).toBe(55);
    const opList = await listFor(op.href!);
    expect(vendors(opList)).toEqual(["Example Courier", "Example Paper Co.", "Example Print Shop"]);
    expect(total(opList)).toBe(100);

    // Same-named sub-categories, one under each group.
    const cogsSub = rowIn(r.rows, "Cost of Goods Sold", "Example Parts");
    const opSub = rowIn(r.rows, "Operating Expenses", "Example Parts");
    expect(cogsSub.href).toContain(`category=${cogsParts.sourceId}&`);
    expect(opSub.href).toContain(`category=${opParts.sourceId}&`);
    const cogsSubList = await listFor(cogsSub.href!);
    expect(vendors(cogsSubList)).toEqual(["Example Bolts"]);
    expect(total(cogsSubList)).toBe(cogsSub.cells.at(-1));
    const opSubList = await listFor(opSub.href!);
    expect(vendors(opSubList)).toEqual(["Example Courier", "Example Print Shop"]);
    expect(total(opSubList)).toBe(opSub.cells.at(-1));

    // Each month's cell links to that month's expenses of that category only.
    const [, aprOp] = op.cellHrefs!;
    const aprOpList = await listFor(aprOp!);
    expect(vendors(aprOpList)).toEqual(["Example Courier", "Example Print Shop"]);
    expect(total(aprOpList)).toBe(op.cells[1]);
    const [marCogs] = cogs.cellHrefs!;
    expect(vendors(await listFor(marCogs!))).toEqual(["Example Mill"]);
  });

  it("keeps the two categories apart in the Detail view", async () => {
    await books();
    const r = runReport(app.db, "expense-report", { ...range, view: "details" });
    const totals = r.rows
      .filter((x) => x.kind === "subtotal" && x.label === "Total Example Freight")
      .map((x) => Number(x.cells.at(-1)))
      .sort((a, b) => a - b);
    expect(totals).toEqual([25, 40]);
  });

  it("still opens name-only links, and links Uncategorized by name", async () => {
    await books();
    await add("expenses", {
      vendor: "Example Diner",
      currencyCode: "USD",
      date: "2026-03-15",
      amount: 12,
    });
    // An older link by name matches every category with that name, as before.
    const byName = await listFor(
      "/expenses?category=Example+Freight&from=2026-03-01&to=2026-04-30&currency=USD&archived=include&exact=1",
    );
    expect(vendors(byName)).toEqual(["Example Mill", "Example Paper Co."]);

    const r = runReport(app.db, "expense-report", range);
    const uncategorized = rowIn(r.rows, "Operating Expenses", "Uncategorized Expenses");
    expect(uncategorized.href).toContain("category=Uncategorized+Expenses&");
    expect(vendors(await listFor(uncategorized.href!))).toEqual(["Example Diner"]);
  });
});

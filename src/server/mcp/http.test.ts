/**
 * Transport-level tests for POST /api/mcp (src/server/mcp/http.ts):
 * auth-before-large-body, IP and per-member rate limits, demo mode, refreshed session cookies,
 * 1 MiB body enforcement for non-receipt calls, and large uploads over cookie & OAuth sessions.
 * Fictional data only.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { createTeamMemberRecord } from "../services/auth-service";
import { JSON_BODY_LIMIT, UPLOAD_BODY_LIMIT } from "../rpc";
import { MCP_UNAUTHENTICATED_LIMIT } from "../ops/execute";
import { MCP_RATE_LIMIT } from "../ops/mcp";
import { MCP_MAX_BATCH } from "./server";

const ORIGIN = "https://books.example.com";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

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

function pdf(label: string, size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(`%PDF-1.4 ${label}\n`));
  return bytes;
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function unreadStream() {
  let pulled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        pulled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, wasPulled: () => pulled };
}

async function createExpense(app: App, headers: Record<string, string>) {
  const res = await app.request(
    "POST",
    "/api/mcp",
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "create_expense",
        arguments: {
          vendor: "Paper Supply Co.",
          amount: 18.25,
          date: "2026-04-02",
          currencyCode: "USD",
        },
      },
    },
    { Cookie: "", ...headers },
  );
  expect(res.status).toBe(200);
  expect(res.json.result.isError).toBeUndefined();
  return JSON.parse(res.json.result.content[0].text).data.sourceId as string;
}

/** Runs OAuth DCR + authorize + consent + PKCE exchange and returns a write-capable access token. */
async function mintOAuthAccessToken(app: App): Promise<string> {
  const regRes = await app.app.request(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.70" },
    body: JSON.stringify({
      client_name: "Test Assistant",
      redirect_uris: [CLAUDE_CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(regRes.status).toBe(201);
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-1",
    scope: "mcp:read mcp:write",
    resource: `${ORIGIN}/api/mcp`,
  }).toString();

  const azRes = await app.app.request(`${ORIGIN}/api/auth/oauth2/authorize?${query}`, {
    method: "GET",
    headers: { Cookie: app.getCookie(), "cf-connecting-ip": "198.51.100.71" },
  });
  expect(azRes.status).toBe(302);
  const consentLocation = new URL(azRes.headers.get("location")!, ORIGIN);

  const approved = await app.request(
    "POST",
    "/api/auth/oauth2/consent",
    { accept: true, scope: "mcp:read mcp:write", oauth_query: consentLocation.search.slice(1) },
    { "cf-connecting-ip": "198.51.100.72" },
  );
  expect(approved.status).toBe(200);
  const code = new URL(approved.json.url).searchParams.get("code")!;

  const tokenRes = await app.app.request(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "cf-connecting-ip": "198.51.100.73",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CLAUDE_CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
      resource: `${ORIGIN}/api/mcp`,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

describe("MCP HTTP transport (/api/mcp)", () => {
  it("rejects unauthenticated requests without reading the body", async () => {
    const app = await setupOwner();
    const { stream, wasPulled } = unreadStream();
    const res = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    expect(wasPulled()).toBe(false);
  });

  it("rejects invalid bearer tokens before buffering > 1 MiB and enforces the failed-bearer IP limit", async () => {
    const app = await setupOwner();

    // Declared Content-Length > 1 MiB: never pulls from body.
    const declared = unreadStream();
    const badDeclared = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer fbos_not-real",
        "Content-Length": String(JSON_BODY_LIMIT + 1024),
        "cf-connecting-ip": "198.51.100.44",
      },
      body: declared.stream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(badDeclared.status).toBe(401);
    expect(declared.wasPulled()).toBe(false);

    // Chunked (no Content-Length) > 1 MiB: cancels stream as soon as it crosses 1 MiB.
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
    const badChunked = await app.app.request(`${ORIGIN}/api/mcp`, {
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
    expect(chunksEmitted).toBeLessThanOrEqual(6);

    // Exhaust remaining failed-bearer IP limit, then verify 429 before reading body.
    for (let i = 2; i < MCP_UNAUTHENTICATED_LIMIT; i++) {
      const r = await app.request(
        "POST",
        "/api/mcp",
        { jsonrpc: "2.0", id: 1, method: "ping" },
        {
          Cookie: "",
          Authorization: "Bearer fbos_not-real",
          "cf-connecting-ip": "198.51.100.44",
        },
      );
      expect(r.status).toBe(401);
    }
    const limited = unreadStream();
    const over = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer fbos_not-real",
        "Content-Length": String(JSON_BODY_LIMIT + 1024),
        "cf-connecting-ip": "198.51.100.44",
      },
      body: limited.stream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(over.headers.get("www-authenticate")).toContain("resource_metadata=");
    expect(limited.wasPulled()).toBe(false);
  });

  it("rejects an exhausted member's per-member rate limit with 429 before reading a large body", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Member" })).json;

    const batch = Array.from({ length: MCP_MAX_BATCH }, (_, i) => ({
      jsonrpc: "2.0",
      id: i,
      method: "ping",
    }));
    let sent = 0;
    while (sent + MCP_MAX_BATCH <= MCP_RATE_LIMIT) {
      const res = await app.request("POST", "/api/mcp", batch, {
        Cookie: "",
        Authorization: `Bearer ${token}`,
      });
      expect(res.status).toBe(200);
      sent += MCP_MAX_BATCH;
    }
    while (sent < MCP_RATE_LIMIT) {
      const res = await app.request(
        "POST",
        "/api/mcp",
        { jsonrpc: "2.0", id: sent, method: "ping" },
        { Cookie: "", Authorization: `Bearer ${token}` },
      );
      expect(res.status).toBe(200);
      sent += 1;
    }

    const body = unreadStream();
    const limited = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Content-Length": String(JSON_BODY_LIMIT + 1024),
      },
      body: body.stream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Too many MCP requests/),
    });
    expect(body.wasPulled()).toBe(false);
  });

  it("blocks large MCP requests in demo mode before reading the body", async () => {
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
    const body = unreadStream();
    const res = await demoApp.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoCookie,
        "Content-Length": String(JSON_BODY_LIMIT + 1024),
      },
      body: body.stream,
      // @ts-expect-error duplex is required by Node's undici Request for ReadableStream bodies
      duplex: "half",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ ok: false, demo: "off" });
    expect(body.wasPulled()).toBe(false);
  });

  it("preserves refreshed session Set-Cookie from preflight on both success and error responses", async () => {
    const app = await setupOwner();
    const cookie = app.getCookie();
    const expenseId = await createExpense(app, { Cookie: cookie });

    const putSessionInRefreshWindow = () => {
      app.directory.sqlite
        .prepare("UPDATE auth_session SET expires_at = ?")
        .run(Date.now() + 2 * 24 * 60 * 60 * 1000);
    };

    // 1. Successful large attach_expense_receipt call preserves the preflight Set-Cookie.
    putSessionInRefreshWindow();
    const largeOk = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "attach_expense_receipt",
          arguments: {
            expenseSourceId: expenseId,
            filename: "cookie-receipt.pdf",
            content: b64(pdf("cookie-ok", 1024 * 1024)),
          },
        },
      }),
    });
    expect(largeOk.status).toBe(200);
    expect(largeOk.headers.getSetCookie().some((c) => c.startsWith("bosbooks_session="))).toBe(
      true,
    );
    const okJson = (await largeOk.json()) as { result: { isError?: boolean } };
    expect(okJson.result.isError).toBeUndefined();

    // 2. Error response (400 invalid JSON after preflight) also preserves Set-Cookie.
    putSessionInRefreshWindow();
    const badJsonBody = `{${" ".repeat(JSON_BODY_LIMIT + 128)}not-json`;
    const badJson = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "Content-Length": String(Buffer.byteLength(badJsonBody)),
      },
      body: badJsonBody,
    });
    expect(badJson.status).toBe(400);
    expect(badJson.headers.getSetCookie().some((c) => c.startsWith("bosbooks_session="))).toBe(
      true,
    );

    // 3. Error response (413 non-receipt body > 1 MiB after preflight) also preserves Set-Cookie.
    putSessionInRefreshWindow();
    const bigPingBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "ping",
      params: { pad: "x".repeat(JSON_BODY_LIMIT + 1024) },
    });
    const bigPing = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "Content-Length": String(Buffer.byteLength(bigPingBody)),
      },
      body: bigPingBody,
    });
    expect(bigPing.status).toBe(413);
    expect(bigPing.headers.getSetCookie().some((c) => c.startsWith("bosbooks_session="))).toBe(
      true,
    );
  });

  it.each([
    [
      "a single non-receipt request over 1 MiB",
      () => ({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        params: { pad: "x".repeat(JSON_BODY_LIMIT + 1024) },
      }),
    ],
    [
      "a batch without attach_expense_receipt over 1 MiB",
      () => [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ping",
          params: { pad: "x".repeat(JSON_BODY_LIMIT + 1024) },
        },
      ],
    ],
    [
      "a batch smuggling > 1 MiB in a non-receipt message alongside attach_expense_receipt",
      (expenseId: string) => [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "attach_expense_receipt",
            arguments: { expenseSourceId: expenseId, filename: "tiny.pdf", content: b64(pdf("t")) },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "ping",
          params: { pad: "x".repeat(JSON_BODY_LIMIT + 1024) },
        },
      ],
    ],
  ])("returns 413 for %s", async (_label, buildBody) => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, { Authorization: `Bearer ${token}` });

    const res = await app.request("POST", "/api/mcp", buildBody(expenseId), {
      Cookie: "",
      Authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(413);
  });

  it("allows a > 1 MiB batch combining a small non-receipt message with attach_expense_receipt", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;
    const expenseId = await createExpense(app, { Authorization: `Bearer ${token}` });

    const size = 1024 * 1024;
    const validBatch = await app.request(
      "POST",
      "/api/mcp",
      [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "attach_expense_receipt",
            arguments: {
              expenseSourceId: expenseId,
              filename: "batch.pdf",
              content: b64(pdf("batch", size)),
            },
          },
        },
      ],
      { Cookie: "", Authorization: `Bearer ${token}` },
    );
    expect(validBatch.status).toBe(200);
    expect(validBatch.json).toHaveLength(2);
    expect(validBatch.json[0]).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(validBatch.json[1].result.isError).toBeUndefined();
    expect(JSON.parse(validBatch.json[1].result.content[0].text).data.byteLength).toBe(size);
  });

  it("returns 413 for any request over UPLOAD_BODY_LIMIT", async () => {
    const app = await setupOwner();
    const { token } = (await app.request("POST", "/api/auth/tokens", { name: "Full Access" })).json;

    const overUpload = await app.app.request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Content-Length": String(UPLOAD_BODY_LIMIT + 1),
      },
      body: "{}",
    });
    expect(overUpload.status).toBe(413);
  });

  it("allows a > 1 MiB attach_expense_receipt upload with an OAuth access token", async () => {
    const app = await setupOwner();
    const accessToken = await mintOAuthAccessToken(app);
    const expenseId = await createExpense(app, { Authorization: `Bearer ${accessToken}` });

    const size = 2 * 1024 * 1024;
    const res = await app.request(
      "POST",
      "/api/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "attach_expense_receipt",
          arguments: {
            expenseSourceId: expenseId,
            filename: "oauth-scan.pdf",
            content: b64(pdf("oauth", size)),
          },
        },
      },
      { Cookie: "", Authorization: `Bearer ${accessToken}` },
    );
    expect(res.status).toBe(200);
    expect(res.json.result.isError).toBeUndefined();
    expect(JSON.parse(res.json.result.content[0].text).data).toMatchObject({
      originalFilename: "oauth-scan.pdf",
      mediaType: "application/pdf",
      byteLength: size,
    });
  });

  it("allows a > 1 MiB attach_expense_receipt upload with a cookie session", async () => {
    const app = await setupOwner();
    const cookie = app.getCookie();
    const expenseId = await createExpense(app, { Cookie: cookie });

    const size = 2 * 1024 * 1024;
    const res = await app.request(
      "POST",
      "/api/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "attach_expense_receipt",
          arguments: {
            expenseSourceId: expenseId,
            filename: "session-scan.pdf",
            content: b64(pdf("session", size)),
          },
        },
      },
      { Cookie: cookie },
    );
    expect(res.status).toBe(200);
    expect(res.json.result.isError).toBeUndefined();
    expect(JSON.parse(res.json.result.content[0].text).data).toMatchObject({
      originalFilename: "session-scan.pdf",
      mediaType: "application/pdf",
      byteLength: size,
    });
  });
});

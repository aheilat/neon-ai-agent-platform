import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAgent: vi.fn(),
  resolveSession: vi.fn(),
  getPool: vi.fn(),
  complete: vi.fn(),
}));

vi.mock("./agentRepository", () => ({ getIndependentAgentInTenant: mocks.getAgent }));
vi.mock("./runtime", () => ({ resolveIndependentWorkspaceSession: mocks.resolveSession }));
vi.mock("./postgres", () => ({ getIndependentPostgresPool: mocks.getPool }));
vi.mock("../metaEmbeddedSignup", async importActual => ({ ...(await importActual<typeof import("../metaEmbeddedSignup")>()), completeMetaEmbeddedSignup: mocks.complete }));

import { encryptBusinessToken } from "../metaEmbeddedSignup";
import { registerIndependentEmbeddedWhatsAppRoutes } from "./whatsappEmbeddedRoutes";

const TOKEN = `EAAG${"x".repeat(40)}`;
const ENV_KEYS = ["META_APP_ID", "VITE_META_APP_ID", "META_EMBEDDED_SIGNUP_CONFIG_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_CREDENTIAL_ENCRYPTION_KEY", "JWT_SECRET"] as const;
const savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
const graphCalls: Array<{ url: string; method: string; authorization: string | null; body?: any }> = [];
let graphReply: () => { ok: boolean; status: number; json: unknown } = () => ({ ok: true, status: 200, json: {} });

function enableEmbedded() {
  process.env.META_APP_ID = "123456789";
  process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = "987654321";
  process.env.WHATSAPP_APP_SECRET = "app-secret";
}

type PoolOptions = { credential?: boolean; phoneTakenBy?: number; status?: unknown; saved?: boolean; deleted?: boolean };
function fakePool(options: PoolOptions = {}) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('select i."configJson"')) return { rows: options.status ? [options.status] : [] };
    if (sql.includes("insert into public.channel_integrations")) return { rows: options.saved === false ? [] : [{ channelIntegrationId: 5 }] };
    if (sql.includes("with target as")) return { rows: options.deleted === false ? [] : [{ id: 5 }] };
    if (sql.includes('i."agentId" = $2')) return { rows: options.credential ? [{ encryptedBusinessToken: encryptBusinessToken(TOKEN), whatsappBusinessAccountId: "555666777", phoneNumberId: "111222333" }] : [] };
    if (sql.includes(`"configJson"->>'phoneNumberId'`)) return { rows: options.phoneTakenBy ? [{ agentId: options.phoneTakenBy }] : [] };
    return { rows: [] };
  });
  return { query } as any;
}

async function serve() {
  const app = express();
  registerIndependentEmbeddedWhatsAppRoutes(app);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  return { base, close: () => server.close() };
}

const authed = { "content-type": "application/json", authorization: "Bearer t" };
const signup = { code: "AQD-code-from-meta-123", phoneNumberId: "111222333", whatsappBusinessAccountId: "555666777", businessPortfolioId: "888999000", pin: "123456" };
const completedByMeta = { phoneNumberId: "111222333", whatsappBusinessAccountId: "555666777", businessPortfolioId: "888999000", encryptedBusinessToken: "v1.encrypted", displayPhoneNumber: "+968 7519 2909", verifiedName: "Neon", qualityRating: "GREEN", codeVerificationStatus: "VERIFIED" };

beforeEach(() => {
  for (const key of ENV_KEYS) { savedEnv[key] = process.env[key]; delete process.env[key]; }
  process.env.WHATSAPP_CREDENTIAL_ENCRYPTION_KEY = "unit-test-encryption-key";
  vi.clearAllMocks();
  graphCalls.length = 0;
  graphReply = () => ({ ok: true, status: 200, json: {} });
  mocks.resolveSession.mockResolvedValue({ workspace: { id: 7 } });
  mocks.getAgent.mockResolvedValue({ id: 2 });
  mocks.complete.mockResolvedValue(completedByMeta);
  // Only calls to Meta are intercepted; calls to the local test server go through the real fetch.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith("https://graph.facebook.com")) return realFetch(input as any, init);
    const headers = new Headers(init?.headers);
    graphCalls.push({ url, method: init?.method ?? "GET", authorization: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const reply = graphReply();
    return { ok: reply.ok, status: reply.status, json: async () => reply.json } as Response;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; }
});

describe("authentication and tenant isolation", () => {
  it.each([
    ["GET", "/api/external/whatsapp/embedded-config"],
    ["GET", "/api/external/agents/2/whatsapp/status"],
    ["POST", "/api/external/agents/2/whatsapp/embedded"],
    ["DELETE", "/api/external/agents/2/whatsapp/embedded"],
    ["GET", "/api/external/agents/2/whatsapp/templates"],
    ["POST", "/api/external/agents/2/whatsapp/templates"],
  ])("%s %s needs a signed-in workspace", async (method, path) => {
    mocks.resolveSession.mockResolvedValue(undefined);
    mocks.getPool.mockReturnValue(fakePool());
    const { base, close } = await serve();
    const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
    close();
    expect(res.status).toBe(401);
    expect(graphCalls).toHaveLength(0);
  });

  it("returns 404 for an agent of another workspace and never reads credentials or calls Meta", async () => {
    enableEmbedded();
    mocks.getAgent.mockResolvedValue(undefined);
    const pool = fakePool({ credential: true });
    mocks.getPool.mockReturnValue(pool);
    const { base, close } = await serve();
    const responses = await Promise.all([
      fetch(`${base}/api/external/agents/2/whatsapp/status`, { headers: authed }),
      fetch(`${base}/api/external/agents/2/whatsapp/templates`, { headers: authed }),
      fetch(`${base}/api/external/agents/2/whatsapp/embedded`, { method: "POST", headers: authed, body: JSON.stringify(signup) }),
      fetch(`${base}/api/external/agents/2/whatsapp/embedded`, { method: "DELETE", headers: authed }),
    ]);
    close();
    expect(responses.map(r => r.status)).toEqual([404, 404, 404, 404]);
    expect(mocks.getAgent).toHaveBeenCalledWith(pool, 7, 2);
    expect(pool.query).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
    expect(graphCalls).toHaveLength(0);
  });

  it("rejects an invalid agent id", async () => {
    mocks.getPool.mockReturnValue(fakePool());
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/abc/whatsapp/status`, { headers: authed });
    close();
    expect(res.status).toBe(400);
  });
});

describe("embedded-config", () => {
  it("is disabled until Meta is configured, then exposes only public values", async () => {
    mocks.getPool.mockReturnValue(fakePool());
    const { base, close } = await serve();
    expect(await (await fetch(`${base}/api/external/whatsapp/embedded-config`, { headers: authed })).json()).toEqual({ enabled: false });
    enableEmbedded();
    const body = await (await fetch(`${base}/api/external/whatsapp/embedded-config`, { headers: authed })).json();
    close();
    expect(body).toMatchObject({ enabled: true, appId: "123456789", configId: "987654321" });
    expect(JSON.stringify(body)).not.toContain("app-secret");
  });
});

describe("connection status", () => {
  it("returns the stored connection without any credential", async () => {
    mocks.getPool.mockReturnValue(fakePool({ status: { configJson: { phoneNumberId: "111222333", displayPhoneNumber: "+968 7519 2909", verifiedName: "Neon" }, hasCredential: true } }));
    const { base, close } = await serve();
    const body = await (await fetch(`${base}/api/external/agents/2/whatsapp/status`, { headers: authed })).json();
    close();
    expect(body).toMatchObject({ linked: true, source: "embedded", displayPhoneNumber: "+968 7519 2909" });
    expect(JSON.stringify(body)).not.toMatch(/token|encrypted/i);
  });
});

describe("POST /whatsapp/embedded (complete the Meta signup)", () => {
  async function post(body: unknown) {
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/embedded`, { method: "POST", headers: authed, body: JSON.stringify(body) });
    const json = await res.json();
    close();
    return { res, json };
  }

  it("is unavailable until Meta is configured", async () => {
    mocks.getPool.mockReturnValue(fakePool());
    const { res } = await post(signup);
    expect(res.status).toBe(503);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it.each([
    ["a short code", { ...signup, code: "abc" }],
    ["a non-numeric phone number id", { ...signup, phoneNumberId: "12ab" }],
    ["a non-numeric account id", { ...signup, whatsappBusinessAccountId: "x" }],
    ["a non-numeric portfolio id", { ...signup, businessPortfolioId: "bad" }],
    ["a PIN that is not 6 digits", { ...signup, pin: "12345" }],
    ["a missing PIN", { ...signup, pin: undefined }],
  ])("rejects %s before calling Meta", async (_label, body) => {
    enableEmbedded();
    mocks.getPool.mockReturnValue(fakePool());
    const { res } = await post(body);
    expect(res.status).toBe(400);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("refuses a number that already belongs to another agent", async () => {
    enableEmbedded();
    mocks.getPool.mockReturnValue(fakePool({ phoneTakenBy: 9 }));
    const { res } = await post(signup);
    expect(res.status).toBe(409);
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it("saves nothing and reports a clear error when Meta rejects the signup", async () => {
    enableEmbedded();
    const pool = fakePool();
    mocks.getPool.mockReturnValue(pool);
    mocks.complete.mockRejectedValue(new Error("Meta signup code could not be exchanged"));
    const { res, json } = await post(signup);
    expect(res.status).toBe(502);
    expect(json.detail).toContain("could not be exchanged");
    expect(pool.query.mock.calls.some(([sql]: [string]) => sql.includes("insert into"))).toBe(false);
  });

  it("completes the signup, stores it for this workspace and agent, and never returns a token", async () => {
    enableEmbedded();
    const pool = fakePool();
    mocks.getPool.mockReturnValue(pool);
    const { res, json } = await post(signup);
    expect(res.status).toBe(200);
    expect(mocks.complete).toHaveBeenCalledWith({ code: signup.code, phoneNumberId: "111222333", whatsappBusinessAccountId: "555666777", businessPortfolioId: "888999000", pin: "123456" });
    const insert = pool.query.mock.calls.find(([sql]: [string]) => sql.includes("insert into public.channel_integrations"));
    expect(insert[1].slice(0, 2)).toEqual([7, 2]);
    expect(insert[1]).toContain("v1.encrypted");
    expect(json).toEqual({ ok: true, displayPhoneNumber: "+968 7519 2909", verifiedName: "Neon", qualityRating: "GREEN", setupStatus: "awaiting_customer_billing" });
    expect(JSON.stringify(json)).not.toContain("encrypted");
  });

  it("allows reconnecting the same number to the same agent", async () => {
    enableEmbedded();
    mocks.getPool.mockReturnValue(fakePool({ phoneTakenBy: 2 }));
    const { res } = await post(signup);
    expect(res.status).toBe(200);
  });
});

describe("DELETE /whatsapp/embedded (disconnect)", () => {
  it("refuses numbers that were linked by hand", async () => {
    mocks.getPool.mockReturnValue(fakePool({ credential: false }));
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/embedded`, { method: "DELETE", headers: authed });
    close();
    expect(res.status).toBe(404);
    expect(graphCalls).toHaveLength(0);
  });

  it("unsubscribes the customer's webhook with their own token, then deletes the credential", async () => {
    const pool = fakePool({ credential: true });
    mocks.getPool.mockReturnValue(pool);
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/embedded`, { method: "DELETE", headers: authed });
    close();
    expect(res.status).toBe(200);
    expect(graphCalls).toEqual([expect.objectContaining({ method: "DELETE", authorization: `Bearer ${TOKEN}`, url: expect.stringMatching(/\/555666777\/subscribed_apps$/) })]);
    expect(pool.query.mock.calls.some(([sql]: [string]) => sql.includes("with target as"))).toBe(true);
  });

  it("still disconnects when Meta refuses the unsubscribe, for example because the token was revoked", async () => {
    const pool = fakePool({ credential: true });
    mocks.getPool.mockReturnValue(pool);
    graphReply = () => ({ ok: false, status: 400, json: { error: { message: "Invalid OAuth access token" } } });
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/embedded`, { method: "DELETE", headers: authed });
    close();
    expect(res.status).toBe(200);
    expect(pool.query.mock.calls.some(([sql]: [string]) => sql.includes("with target as"))).toBe(true);
  });
});

describe("templates", () => {
  it("asks the customer to connect through Meta first when there is no stored credential", async () => {
    mocks.getPool.mockReturnValue(fakePool({ credential: false }));
    const { base, close } = await serve();
    const list = await fetch(`${base}/api/external/agents/2/whatsapp/templates`, { headers: authed });
    const create = await fetch(`${base}/api/external/agents/2/whatsapp/templates`, { method: "POST", headers: authed, body: JSON.stringify({ name: "hello", category: "UTILITY", language: "ar", body: "أهلاً" }) });
    close();
    expect([list.status, create.status]).toEqual([409, 409]);
    expect(graphCalls).toHaveLength(0);
  });

  it("lists the customer's templates from their own account using their own token", async () => {
    mocks.getPool.mockReturnValue(fakePool({ credential: true }));
    graphReply = () => ({ ok: true, status: 200, json: { data: [{ id: "1", name: "welcome", category: "MARKETING", status: "APPROVED", language: "ar", components: [{ secret: "x" }] }] } });
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/templates`, { headers: authed });
    close();
    expect(await res.json()).toEqual({ templates: [{ id: "1", name: "welcome", category: "MARKETING", status: "APPROVED", language: "ar" }] });
    expect(graphCalls[0]).toMatchObject({ method: "GET", authorization: `Bearer ${TOKEN}` });
    expect(graphCalls[0].url).toMatch(/\/555666777\/message_templates\?fields=name,category,status,language&limit=50$/);
  });

  it("reports a Meta failure while listing", async () => {
    mocks.getPool.mockReturnValue(fakePool({ credential: true }));
    graphReply = () => ({ ok: false, status: 400, json: { error: { message: "Unsupported get request" } } });
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/templates`, { headers: authed });
    close();
    expect(res.status).toBe(502);
    expect((await res.json()).detail).toBe("Unsupported get request");
  });

  it.each([
    ["an invalid name", { name: "Order Update", category: "UTILITY", language: "ar", body: "نص" }],
    ["variables", { name: "order_update", category: "UTILITY", language: "ar", body: "أهلاً {{1}}" }],
    ["an unsupported category", { name: "order_update", category: "AUTHENTICATION", language: "ar", body: "نص" }],
    ["an unsupported language", { name: "order_update", category: "UTILITY", language: "fr", body: "نص" }],
  ])("rejects %s before calling Meta", async (_label, body) => {
    mocks.getPool.mockReturnValue(fakePool({ credential: true }));
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/templates`, { method: "POST", headers: authed, body: JSON.stringify(body) });
    close();
    expect(res.status).toBe(400);
    expect(graphCalls).toHaveLength(0);
  });

  it("creates a body-only template in the customer's account", async () => {
    mocks.getPool.mockReturnValue(fakePool({ credential: true }));
    graphReply = () => ({ ok: true, status: 200, json: { id: "546151681022936", status: "PENDING", category: "UTILITY" } });
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/templates`, { method: "POST", headers: authed, body: JSON.stringify({ name: "order_update", category: "UTILITY", language: "ar", body: "تم استلام طلبك." }) });
    close();
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, id: "546151681022936", status: "PENDING", category: "UTILITY" });
    expect(graphCalls[0]).toMatchObject({ method: "POST", authorization: `Bearer ${TOKEN}` });
    expect(graphCalls[0].url).toMatch(/\/555666777\/message_templates$/);
    expect(graphCalls[0].body).toEqual({ name: "order_update", language: "ar", category: "UTILITY", components: [{ type: "BODY", text: "تم استلام طلبك." }] });
  });

  it("passes Meta's reason along when it refuses a template", async () => {
    mocks.getPool.mockReturnValue(fakePool({ credential: true }));
    graphReply = () => ({ ok: false, status: 400, json: { error: { message: "Template name already exists for this language" } } });
    const { base, close } = await serve();
    const res = await fetch(`${base}/api/external/agents/2/whatsapp/templates`, { method: "POST", headers: authed, body: JSON.stringify({ name: "order_update", category: "UTILITY", language: "ar", body: "نص" }) });
    close();
    expect(res.status).toBe(502);
    expect((await res.json()).detail).toContain("already exists");
  });
});

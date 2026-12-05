import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptBusinessToken } from "../metaEmbeddedSignup";
import {
  deleteIndependentEmbeddedConnection,
  getIndependentBusinessTokenForPhoneNumberId,
  getIndependentEmbeddedCredentialForAgent,
  getIndependentEmbeddedSignupConfig,
  getIndependentWhatsAppConnectionStatus,
  isPhoneNumberLinkedToAnotherAgent,
  saveIndependentEmbeddedConnection,
} from "./whatsappCredentials";

const TOKEN = `EAAG${"x".repeat(40)}`;
const ENV_KEYS = ["META_APP_ID", "VITE_META_APP_ID", "META_EMBEDDED_SIGNUP_CONFIG_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_CREDENTIAL_ENCRYPTION_KEY", "JWT_SECRET"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) { saved[key] = process.env[key]; delete process.env[key]; }
  process.env.WHATSAPP_CREDENTIAL_ENCRYPTION_KEY = "unit-test-encryption-key";
});
afterEach(() => {
  for (const key of ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
});

const poolReturning = (rows: unknown[]) => ({ query: vi.fn(async () => ({ rows })) }) as any;

describe("getIndependentEmbeddedSignupConfig", () => {
  it("stays disabled until the app, config, app secret and encryption key are all present", () => {
    expect(getIndependentEmbeddedSignupConfig()).toEqual({ enabled: false });
    process.env.META_APP_ID = "123456789";
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = "987654321";
    expect(getIndependentEmbeddedSignupConfig()).toEqual({ enabled: false }); // no app secret yet
    process.env.WHATSAPP_APP_SECRET = "app-secret";
    delete process.env.WHATSAPP_CREDENTIAL_ENCRYPTION_KEY;
    expect(getIndependentEmbeddedSignupConfig()).toEqual({ enabled: false }); // no encryption key
  });

  it("returns only the public values when everything is configured, never a secret", () => {
    process.env.META_APP_ID = "123456789";
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = "987654321";
    process.env.WHATSAPP_APP_SECRET = "app-secret";
    const config = getIndependentEmbeddedSignupConfig();
    expect(config).toMatchObject({ enabled: true, appId: "123456789", configId: "987654321" });
    expect(JSON.stringify(config)).not.toContain("app-secret");
    expect(JSON.stringify(config)).not.toContain("unit-test-encryption-key");
  });

  it("accepts JWT_SECRET as the encryption key, exactly like the managed deployment", () => {
    delete process.env.WHATSAPP_CREDENTIAL_ENCRYPTION_KEY;
    process.env.JWT_SECRET = "managed-secret";
    process.env.META_APP_ID = "123456789";
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = "987654321";
    process.env.WHATSAPP_APP_SECRET = "app-secret";
    expect(getIndependentEmbeddedSignupConfig().enabled).toBe(true);
  });
});

describe("getIndependentBusinessTokenForPhoneNumberId", () => {
  it("returns the decrypted token of the customer who owns the number", async () => {
    const pool = poolReturning([{ encryptedBusinessToken: encryptBusinessToken(TOKEN) }]);
    expect(await getIndependentBusinessTokenForPhoneNumberId(pool, "111222333")).toBe(TOKEN);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("whatsapp_embedded_credentials"), ["111222333"]);
  });

  it("returns undefined for a manually linked number so the platform token is used", async () => {
    expect(await getIndependentBusinessTokenForPhoneNumberId(poolReturning([]), "111222333")).toBeUndefined();
  });

  it("never throws: a database failure or an unreadable credential falls back to undefined", async () => {
    const failing = { query: vi.fn(async () => { throw new Error("db down"); }) } as any;
    expect(await getIndependentBusinessTokenForPhoneNumberId(failing, "111222333")).toBeUndefined();
    expect(await getIndependentBusinessTokenForPhoneNumberId(poolReturning([{ encryptedBusinessToken: "garbage" }]), "111222333")).toBeUndefined();
  });

  it("cannot read a token that was encrypted with a different key", async () => {
    const ciphertext = encryptBusinessToken(TOKEN);
    process.env.WHATSAPP_CREDENTIAL_ENCRYPTION_KEY = "another-key";
    expect(await getIndependentBusinessTokenForPhoneNumberId(poolReturning([{ encryptedBusinessToken: ciphertext }]), "111222333")).toBeUndefined();
  });
});

describe("getIndependentEmbeddedCredentialForAgent", () => {
  it("scopes the lookup to the workspace and agent and decrypts the token", async () => {
    const pool = poolReturning([{ encryptedBusinessToken: encryptBusinessToken(TOKEN), whatsappBusinessAccountId: "555666777", phoneNumberId: "111222333" }]);
    expect(await getIndependentEmbeddedCredentialForAgent(pool, 7, 2)).toEqual({ token: TOKEN, whatsappBusinessAccountId: "555666777", phoneNumberId: "111222333" });
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('i."tenantId" = $1 and i."agentId" = $2'), [7, 2]);
    expect(await getIndependentEmbeddedCredentialForAgent(poolReturning([]), 7, 2)).toBeUndefined();
  });
});

describe("getIndependentWhatsAppConnectionStatus", () => {
  it("reports not linked, manual and embedded connections without exposing credentials", async () => {
    expect(await getIndependentWhatsAppConnectionStatus(poolReturning([]), 7, 2)).toEqual({ linked: false });
    expect(await getIndependentWhatsAppConnectionStatus(poolReturning([{ configJson: {}, hasCredential: false }]), 7, 2)).toEqual({ linked: false });
    expect(await getIndependentWhatsAppConnectionStatus(poolReturning([{ configJson: { phoneNumberId: "111222333" }, hasCredential: false }]), 7, 2)).toMatchObject({ linked: true, source: "manual", phoneNumberId: "111222333" });
    const embedded = await getIndependentWhatsAppConnectionStatus(poolReturning([{ configJson: { phoneNumberId: "111222333", displayPhoneNumber: "+968 7519 2909", verifiedName: "Neon", qualityRating: "GREEN", setupStatus: "awaiting_customer_billing" }, hasCredential: true }]), 7, 2);
    expect(embedded).toEqual({ linked: true, source: "embedded", phoneNumberId: "111222333", displayPhoneNumber: "+968 7519 2909", verifiedName: "Neon", qualityRating: "GREEN", setupStatus: "awaiting_customer_billing" });
  });
});

describe("isPhoneNumberLinkedToAnotherAgent", () => {
  it("is true only when a different agent owns the number", async () => {
    expect(await isPhoneNumberLinkedToAnotherAgent(poolReturning([{ agentId: 9 }]), "111222333", 2)).toBe(true);
    expect(await isPhoneNumberLinkedToAnotherAgent(poolReturning([{ agentId: 2 }]), "111222333", 2)).toBe(false);
    expect(await isPhoneNumberLinkedToAnotherAgent(poolReturning([]), "111222333", 2)).toBe(false);
  });
});

describe("saveIndependentEmbeddedConnection", () => {
  const completed = { phoneNumberId: "111222333", whatsappBusinessAccountId: "555666777", businessPortfolioId: "888999000", encryptedBusinessToken: "v1.encrypted", displayPhoneNumber: "+968 7519 2909", verifiedName: "Neon", qualityRating: "GREEN", codeVerificationStatus: "VERIFIED" };

  it("writes the channel and the encrypted credential in a single statement", async () => {
    const pool = poolReturning([{ channelIntegrationId: 5 }]);
    const result = await saveIndependentEmbeddedConnection(pool, { tenantId: 7, agentId: 2, completed });
    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = pool.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("insert into public.channel_integrations");
    expect(sql).toContain("insert into public.whatsapp_embedded_credentials");
    expect(params.slice(0, 2)).toEqual([7, 2]);
    expect(params.slice(3)).toEqual(["555666777", "111222333", "888999000", "v1.encrypted"]);
    const config = JSON.parse(params[2] as string);
    expect(config).toMatchObject({ phoneNumberId: "111222333", whatsappBusinessAccountId: "555666777", displayPhoneNumber: "+968 7519 2909", setupProvider: "meta_embedded_signup", setupStatus: "awaiting_customer_billing" });
    expect(JSON.stringify(config)).not.toContain("encrypted");
    expect(result).toMatchObject({ channelIntegrationId: 5 });
  });

  it("fails loudly when nothing was saved", async () => {
    await expect(saveIndependentEmbeddedConnection(poolReturning([]), { tenantId: 7, agentId: 2, completed })).rejects.toThrow("could not be saved");
  });
});

describe("deleteIndependentEmbeddedConnection", () => {
  it("only removes a connection that has a stored customer credential", async () => {
    const pool = poolReturning([{ id: 5 }]);
    expect(await deleteIndependentEmbeddedConnection(pool, 7, 2)).toBe(true);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("exists (select 1 from public.whatsapp_embedded_credentials"), [7, 2]);
    expect(await deleteIndependentEmbeddedConnection(poolReturning([]), 7, 2)).toBe(false);
  });
});

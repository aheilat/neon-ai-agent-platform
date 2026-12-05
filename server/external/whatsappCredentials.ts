import type { Pool } from "pg";
import { GRAPH_API_VERSION, decryptBusinessToken, getEmbeddedSignupPublicConfig, hasCredentialEncryptionKey, type CompletedEmbeddedSignup } from "../metaEmbeddedSignup";

/**
 * Per-customer WhatsApp credentials for the independent (Supabase) runtime.
 *
 * Numbers linked by hand (the existing flow) have no row in `whatsapp_embedded_credentials`; for them the
 * lookup returns `undefined` and callers fall back to the platform-wide WHATSAPP_ACCESS_TOKEN, so the
 * number that already works keeps working unchanged.
 */

export type EmbeddedConnectionSource = "embedded" | "manual";

export function getIndependentEmbeddedSignupConfig(env: NodeJS.ProcessEnv = process.env) {
  const base = getEmbeddedSignupPublicConfig();
  // The button is offered only when every secret the server needs to finish the flow is present,
  // so a customer is never sent to Meta for a connection the server cannot complete.
  const enabled = base.enabled && Boolean(env.WHATSAPP_APP_SECRET) && hasCredentialEncryptionKey();
  return enabled
    ? { enabled: true as const, appId: base.appId, configId: base.configId, graphApiVersion: GRAPH_API_VERSION }
    : { enabled: false as const };
}

/** Token of the customer who owns this phone number, or undefined for a manually linked number. */
export async function getIndependentBusinessTokenForPhoneNumberId(pool: Pool, phoneNumberId: string): Promise<string | undefined> {
  try {
    const result = await pool.query<{ encryptedBusinessToken: string }>(
      `select c."encryptedBusinessToken"
       from public.whatsapp_embedded_credentials c
       join public.channel_integrations i on i.id = c."channelIntegrationId"
       where c."phoneNumberId" = $1 and i.channel = 'whatsapp' and i."isActive" = true
       limit 1`,
      [phoneNumberId],
    );
    const row = result.rows[0];
    return row ? decryptBusinessToken(row.encryptedBusinessToken) : undefined;
  } catch (error) {
    // Never fail a customer's message over a credential lookup; the caller falls back to the platform token.
    console.error("[Independent WhatsApp] Customer credential unavailable", error instanceof Error ? error.name : "unknown");
    return undefined;
  }
}

export type EmbeddedCredential = { token: string; whatsappBusinessAccountId: string; phoneNumberId: string };

/** The connected account of one agent in one workspace, for calls such as template management. */
export async function getIndependentEmbeddedCredentialForAgent(pool: Pool, tenantId: number, agentId: number): Promise<EmbeddedCredential | undefined> {
  const result = await pool.query<{ encryptedBusinessToken: string; whatsappBusinessAccountId: string; phoneNumberId: string }>(
    `select c."encryptedBusinessToken", c."whatsappBusinessAccountId", c."phoneNumberId"
     from public.whatsapp_embedded_credentials c
     join public.channel_integrations i on i.id = c."channelIntegrationId"
     where i."tenantId" = $1 and i."agentId" = $2 and i.channel = 'whatsapp' and i."isActive" = true
     limit 1`,
    [tenantId, agentId],
  );
  const row = result.rows[0];
  if (!row) return undefined;
  return { token: decryptBusinessToken(row.encryptedBusinessToken), whatsappBusinessAccountId: row.whatsappBusinessAccountId, phoneNumberId: row.phoneNumberId };
}

export type WhatsAppConnectionStatus =
  | { linked: false }
  | {
      linked: true;
      source: EmbeddedConnectionSource;
      phoneNumberId: string;
      displayPhoneNumber?: string;
      verifiedName?: string;
      qualityRating?: string;
      setupStatus?: string;
    };

export async function getIndependentWhatsAppConnectionStatus(pool: Pool, tenantId: number, agentId: number): Promise<WhatsAppConnectionStatus> {
  const result = await pool.query<{ configJson: Record<string, unknown> | null; hasCredential: boolean }>(
    `select i."configJson",
            exists(select 1 from public.whatsapp_embedded_credentials c where c."channelIntegrationId" = i.id) as "hasCredential"
     from public.channel_integrations i
     where i."tenantId" = $1 and i."agentId" = $2 and i.channel = 'whatsapp' and i."isActive" = true
     limit 1`,
    [tenantId, agentId],
  );
  const row = result.rows[0];
  const phoneNumberId = typeof row?.configJson?.phoneNumberId === "string" ? row.configJson.phoneNumberId : "";
  if (!row || !phoneNumberId) return { linked: false };
  const text = (key: string) => (typeof row.configJson?.[key] === "string" && row.configJson[key] ? (row.configJson[key] as string) : undefined);
  return {
    linked: true,
    source: row.hasCredential ? "embedded" : "manual",
    phoneNumberId,
    displayPhoneNumber: text("displayPhoneNumber"),
    verifiedName: text("verifiedName"),
    qualityRating: text("qualityRating"),
    setupStatus: text("setupStatus"),
  };
}

/** True when this number already belongs to a different agent, so a second customer cannot take it over. */
export async function isPhoneNumberLinkedToAnotherAgent(pool: Pool, phoneNumberId: string, agentId: number) {
  const result = await pool.query<{ agentId: number }>(
    `select "agentId" from public.channel_integrations
     where channel = 'whatsapp' and "isActive" = true and "configJson"->>'phoneNumberId' = $1
     limit 1`,
    [phoneNumberId],
  );
  const owner = result.rows[0];
  return Boolean(owner && owner.agentId !== agentId);
}

/**
 * Saves the completed Embedded Signup. One statement, so the channel and its encrypted credential are
 * written together or not at all. The token is stored encrypted and is never returned by any route.
 */
export async function saveIndependentEmbeddedConnection(pool: Pool, input: { tenantId: number; agentId: number; completed: CompletedEmbeddedSignup }) {
  const { completed } = input;
  const configJson = {
    phoneNumberId: completed.phoneNumberId,
    whatsappBusinessAccountId: completed.whatsappBusinessAccountId,
    businessPortfolioId: completed.businessPortfolioId,
    displayPhoneNumber: completed.displayPhoneNumber || "",
    verifiedName: completed.verifiedName || "",
    qualityRating: completed.qualityRating || "",
    codeVerificationStatus: completed.codeVerificationStatus || "",
    setupProvider: "meta_embedded_signup",
    setupStatus: "awaiting_customer_billing",
    configuredAt: new Date().toISOString(),
  };
  const result = await pool.query<{ channelIntegrationId: number }>(
    `with integration as (
       insert into public.channel_integrations ("tenantId", "agentId", channel, "isActive", "configJson")
       values ($1, $2, 'whatsapp', true, $3::jsonb)
       on conflict ("agentId", channel) do update set "isActive" = true, "configJson" = excluded."configJson", "updatedAt" = now()
       returning id
     )
     insert into public.whatsapp_embedded_credentials ("tenantId", "channelIntegrationId", "whatsappBusinessAccountId", "phoneNumberId", "businessPortfolioId", "encryptedBusinessToken")
     select $1, id, $4, $5, $6, $7 from integration
     on conflict ("channelIntegrationId") do update set
       "whatsappBusinessAccountId" = excluded."whatsappBusinessAccountId",
       "phoneNumberId" = excluded."phoneNumberId",
       "businessPortfolioId" = excluded."businessPortfolioId",
       "encryptedBusinessToken" = excluded."encryptedBusinessToken",
       "tokenVersion" = 'v1',
       "updatedAt" = now()
     returning "channelIntegrationId"`,
    [input.tenantId, input.agentId, JSON.stringify(configJson), completed.whatsappBusinessAccountId, completed.phoneNumberId, completed.businessPortfolioId ?? null, completed.encryptedBusinessToken],
  );
  if (!result.rows[0]) throw new Error("WhatsApp connection could not be saved");
  return { channelIntegrationId: result.rows[0].channelIntegrationId, configJson };
}

/** Removes the stored customer credential and switches the channel off. Returns false when there was nothing to remove. */
export async function deleteIndependentEmbeddedConnection(pool: Pool, tenantId: number, agentId: number) {
  const result = await pool.query<{ id: number }>(
    `with target as (
       select i.id from public.channel_integrations i
       where i."tenantId" = $1 and i."agentId" = $2 and i.channel = 'whatsapp'
         and exists (select 1 from public.whatsapp_embedded_credentials c where c."channelIntegrationId" = i.id)
     ), removed as (
       delete from public.whatsapp_embedded_credentials where "channelIntegrationId" in (select id from target)
     )
     update public.channel_integrations set "isActive" = false, "updatedAt" = now()
     where id in (select id from target)
     returning id`,
    [tenantId, agentId],
  );
  return Boolean(result.rows[0]);
}

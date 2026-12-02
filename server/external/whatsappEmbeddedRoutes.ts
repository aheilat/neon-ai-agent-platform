import express, { type Express, type Request, type Response } from "express";
import type { Pool } from "pg";
import { validateTemplateDraft } from "@shared/whatsappTemplateRules";
import { GRAPH_API_VERSION, completeMetaEmbeddedSignup } from "../metaEmbeddedSignup";
import { getIndependentAgentInTenant } from "./agentRepository";
import { getIndependentPostgresPool } from "./postgres";
import { resolveIndependentWorkspaceSession } from "./runtime";
import {
  deleteIndependentEmbeddedConnection,
  getIndependentEmbeddedCredentialForAgent,
  getIndependentEmbeddedSignupConfig,
  getIndependentWhatsAppConnectionStatus,
  isPhoneNumberLinkedToAnotherAgent,
  saveIndependentEmbeddedConnection,
} from "./whatsappCredentials";

/**
 * Self-serve WhatsApp connection (Meta Embedded Signup), connection status and template management
 * for the independent runtime. Every route requires the caller's signed-in workspace and only touches
 * agents of that workspace. Customer tokens are stored encrypted and never leave the server.
 */

type Authorized = { tenantId: number; pool: Pool };

function authorizationFromRequest(headers: Request["headers"]) {
  const value = headers.authorization;
  return Array.isArray(value) ? value[0] : value;
}

async function authorize(req: Request, res: Response): Promise<Authorized | undefined> {
  const session = await resolveIndependentWorkspaceSession(authorizationFromRequest(req.headers));
  const pool = getIndependentPostgresPool();
  if (!session || !pool) {
    res.status(401).json({ error: "Supabase authentication or independent database configuration is required" });
    return undefined;
  }
  return { tenantId: session.workspace.id, pool };
}

async function authorizeAgent(req: Request, res: Response): Promise<(Authorized & { agentId: number }) | undefined> {
  const agentId = Number(req.params.agentId);
  if (!Number.isSafeInteger(agentId) || agentId <= 0) {
    res.status(400).json({ error: "Invalid agent ID" });
    return undefined;
  }
  const auth = await authorize(req, res);
  if (!auth) return undefined;
  const agent = await getIndependentAgentInTenant(auth.pool, auth.tenantId, agentId);
  if (!agent) {
    res.status(404).json({ error: "Agent not found" });
    return undefined;
  }
  return { ...auth, agentId: agent.id };
}

class MetaGraphError extends Error {}

async function graphRequest<T>(path: string, token: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(`https://graph.facebook.com/${GRAPH_API_VERSION}${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!response.ok) throw new MetaGraphError(data?.error?.message || "Meta request failed");
  return data;
}

const idPattern = /^\d{5,100}$/;

/** Wraps a handler so an unexpected failure is a JSON 500 and never a hung request. */
function safe(handler: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (error) {
      console.error("[Independent WhatsApp Embedded] Request failed", error instanceof Error ? error.name : "unknown");
      if (!res.headersSent) res.status(500).json({ error: "تعذر إكمال الطلب الآن. حاول لاحقاً." });
    }
  };
}

export function registerIndependentEmbeddedWhatsAppRoutes(app: Express) {
  // Public Meta values the browser needs to open the signup window. Never contains a secret.
  app.get("/api/external/whatsapp/embedded-config", safe(async (req, res) => {
    const auth = await authorize(req, res);
    if (!auth) return;
    return res.json(getIndependentEmbeddedSignupConfig());
  }));

  app.get("/api/external/agents/:agentId/whatsapp/status", safe(async (req, res) => {
    const auth = await authorizeAgent(req, res);
    if (!auth) return;
    return res.json(await getIndependentWhatsAppConnectionStatus(auth.pool, auth.tenantId, auth.agentId));
  }));

  app.post("/api/external/agents/:agentId/whatsapp/embedded", express.json({ limit: "20kb" }), safe(async (req, res) => {
    const auth = await authorizeAgent(req, res);
    if (!auth) return;
    if (!getIndependentEmbeddedSignupConfig().enabled) return res.status(503).json({ error: "الربط الذاتي عبر Meta غير مفعّل بعد على هذه المنصة." });

    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const phoneNumberId = typeof body.phoneNumberId === "string" ? body.phoneNumberId.trim() : "";
    const whatsappBusinessAccountId = typeof body.whatsappBusinessAccountId === "string" ? body.whatsappBusinessAccountId.trim() : "";
    const businessPortfolioId = typeof body.businessPortfolioId === "string" && body.businessPortfolioId.trim() ? body.businessPortfolioId.trim() : undefined;
    const pin = typeof body.pin === "string" ? body.pin : "";
    if (code.length < 10 || code.length > 6000) return res.status(400).json({ error: "رمز جلسة Meta غير صالح أو منتهي. أعد المحاولة." });
    if (!idPattern.test(phoneNumberId) || !idPattern.test(whatsappBusinessAccountId) || (businessPortfolioId && !idPattern.test(businessPortfolioId))) return res.status(400).json({ error: "بيانات الحساب القادمة من Meta غير صالحة." });
    if (!/^\d{6}$/.test(pin)) return res.status(400).json({ error: "رمز أمان WhatsApp يجب أن يكون 6 أرقام." });

    if (await isPhoneNumberLinkedToAnotherAgent(auth.pool, phoneNumberId, auth.agentId)) return res.status(409).json({ error: "هذا الرقم مربوط بوكيل آخر." });

    let completed;
    try {
      completed = await completeMetaEmbeddedSignup({ code, phoneNumberId, whatsappBusinessAccountId, businessPortfolioId, pin });
    } catch (error) {
      console.error("[Independent WhatsApp Embedded] Meta signup failed", error instanceof Error ? error.message : "unknown");
      return res.status(502).json({ error: "تعذر إكمال الربط مع Meta.", detail: error instanceof Error ? error.message : undefined });
    }
    const saved = await saveIndependentEmbeddedConnection(auth.pool, { tenantId: auth.tenantId, agentId: auth.agentId, completed });
    return res.json({
      ok: true,
      displayPhoneNumber: completed.displayPhoneNumber ?? "",
      verifiedName: completed.verifiedName ?? "",
      qualityRating: completed.qualityRating ?? "",
      setupStatus: saved.configJson.setupStatus,
    });
  }));

  app.delete("/api/external/agents/:agentId/whatsapp/embedded", safe(async (req, res) => {
    const auth = await authorizeAgent(req, res);
    if (!auth) return;
    const credential = await getIndependentEmbeddedCredentialForAgent(auth.pool, auth.tenantId, auth.agentId);
    if (!credential) return res.status(404).json({ error: "لا يوجد ربط عبر Meta لهذا الوكيل. الأرقام المربوطة يدوياً لا تُقطع من هنا." });
    // Best effort: stop Meta from sending this customer's events here. A revoked token must not block the disconnect.
    try {
      await graphRequest(`/${credential.whatsappBusinessAccountId}/subscribed_apps`, credential.token, { method: "DELETE" });
    } catch (error) {
      console.warn("[Independent WhatsApp Embedded] Webhook unsubscribe skipped", error instanceof Error ? error.message : "unknown");
    }
    await deleteIndependentEmbeddedConnection(auth.pool, auth.tenantId, auth.agentId);
    return res.json({ ok: true });
  }));

  app.get("/api/external/agents/:agentId/whatsapp/templates", safe(async (req, res) => {
    const auth = await authorizeAgent(req, res);
    if (!auth) return;
    const credential = await getIndependentEmbeddedCredentialForAgent(auth.pool, auth.tenantId, auth.agentId);
    if (!credential) return res.status(409).json({ error: "اربط حساب WhatsApp عبر Meta أولاً لإدارة القوالب." });
    try {
      const data = await graphRequest<{ data?: Array<{ id?: string; name?: string; category?: string; status?: string; language?: string }> }>(
        `/${credential.whatsappBusinessAccountId}/message_templates?fields=name,category,status,language&limit=50`,
        credential.token,
      );
      const templates = (data.data ?? []).map(item => ({ id: item.id ?? "", name: item.name ?? "", category: item.category ?? "", status: item.status ?? "", language: item.language ?? "" }));
      return res.json({ templates });
    } catch (error) {
      return res.status(502).json({ error: "تعذر تحميل القوالب من Meta.", detail: error instanceof Error ? error.message : undefined });
    }
  }));

  app.post("/api/external/agents/:agentId/whatsapp/templates", express.json({ limit: "20kb" }), safe(async (req, res) => {
    const auth = await authorizeAgent(req, res);
    if (!auth) return;
    const draft = validateTemplateDraft((req.body ?? {}) as Record<string, unknown>);
    if (!draft.ok) return res.status(400).json({ error: draft.errors[0], errors: draft.errors });
    const credential = await getIndependentEmbeddedCredentialForAgent(auth.pool, auth.tenantId, auth.agentId);
    if (!credential) return res.status(409).json({ error: "اربط حساب WhatsApp عبر Meta أولاً لإدارة القوالب." });
    try {
      const created = await graphRequest<{ id?: string; status?: string; category?: string }>(`/${credential.whatsappBusinessAccountId}/message_templates`, credential.token, {
        method: "POST",
        body: { name: draft.value.name, language: draft.value.language, category: draft.value.category, components: [{ type: "BODY", text: draft.value.body }] },
      });
      return res.status(201).json({ ok: true, id: created.id ?? "", status: created.status ?? "PENDING", category: created.category ?? draft.value.category });
    } catch (error) {
      return res.status(502).json({ error: "رفضت Meta إنشاء القالب.", detail: error instanceof Error ? error.message : undefined });
    }
  }));
}

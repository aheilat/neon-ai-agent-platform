import type { MetaSignupAssets } from "./whatsappSignupFlow";

/** Browser client for the independent runtime's self-serve WhatsApp routes (server/external/whatsappEmbeddedRoutes.ts). */

export type EmbeddedSignupConfig = { enabled: false } | { enabled: true; appId: string; configId: string; graphApiVersion: string };

export type WhatsAppLinkStatus =
  | { linked: false }
  | {
      linked: true;
      source: "embedded" | "manual";
      phoneNumberId: string;
      displayPhoneNumber?: string;
      verifiedName?: string;
      qualityRating?: string;
      setupStatus?: string;
    };

export type CompleteEmbeddedInput = { code: string; pin: string; assets: MetaSignupAssets };

async function call<T>(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await fetch(path, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const raw = await response.text();
  let payload: unknown = null;
  try { payload = raw ? JSON.parse(raw) : {}; } catch { /* handled below */ }
  if (!response.ok) {
    const message = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string" ? (payload as { error: string }).error : "تعذر إكمال الطلب الآن. حاول لاحقاً.";
    throw new Error(message);
  }
  if (!payload || typeof payload !== "object") throw new Error("وصلت استجابة غير صالحة من الخادم.");
  return payload as T;
}

export const getEmbeddedSignupConfig = (token: string) => call<EmbeddedSignupConfig>(token, "/api/external/whatsapp/embedded-config");

export const getWhatsAppLinkStatus = (token: string, agentId: number) => call<WhatsAppLinkStatus>(token, `/api/external/agents/${agentId}/whatsapp/status`);

export const completeEmbeddedWhatsApp = (token: string, agentId: number, input: CompleteEmbeddedInput) =>
  call<{ ok: true; displayPhoneNumber: string; verifiedName: string; qualityRating: string; setupStatus?: string }>(token, `/api/external/agents/${agentId}/whatsapp/embedded`, {
    method: "POST",
    body: {
      code: input.code,
      pin: input.pin,
      phoneNumberId: input.assets.phone_number_id,
      whatsappBusinessAccountId: input.assets.waba_id,
      businessPortfolioId: input.assets.business_id,
    },
  });

export const disconnectEmbeddedWhatsApp = (token: string, agentId: number) => call<{ ok: true }>(token, `/api/external/agents/${agentId}/whatsapp/embedded`, { method: "DELETE" });

type FacebookSdk = {
  init: (options: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }) => void;
  login: (callback: (response: { authResponse?: { code?: string } }) => void, options: Record<string, unknown>) => void;
};

export function getFacebookSdk(): FacebookSdk | undefined {
  return (window as unknown as { FB?: FacebookSdk }).FB;
}

export function loadFacebookSdk() {
  if (getFacebookSdk()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const existing = document.getElementById("meta-facebook-sdk") as HTMLScriptElement | null;
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("تعذر تحميل Meta SDK")), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.id = "meta-facebook-sdk";
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    script.src = "https://connect.facebook.net/en_US/sdk.js";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("تعذر تحميل Meta SDK"));
    document.head.appendChild(script);
  });
}

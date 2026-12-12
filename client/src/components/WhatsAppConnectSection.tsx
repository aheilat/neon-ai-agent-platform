import { Button } from "@/components/ui/button";
import {
  completeEmbeddedWhatsApp,
  disconnectEmbeddedWhatsApp,
  getEmbeddedSignupConfig,
  getFacebookSdk,
  getWhatsAppLinkStatus,
  loadFacebookSdk,
  type EmbeddedSignupConfig,
  type WhatsAppLinkStatus,
} from "@/lib/independentWhatsApp";
import { getWhatsAppEmbeddedStatus } from "@/lib/whatsappEmbeddedStatus";
import { canCompleteMetaSignup, getMetaSignupCancellationMessage, getMetaSignupFailureMessage, isMetaSignupReadyForPin, type MetaSignupAssets } from "@/lib/whatsappSignupFlow";
import { Loader2, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

type MetaMessage = { type?: string; event?: string; data?: MetaSignupAssets & { error_message?: string } };

/**
 * Real WhatsApp connection card for the independent workspace. It appears only when the server reports that
 * Meta Embedded Signup is fully configured; otherwise it renders `fallback` (the existing "waiting for Meta
 * approval" card), so nothing that works today changes until the platform is ready.
 */
export function WhatsAppConnectSection({ agentId, getToken, fallback }: { agentId: number; getToken: () => Promise<string | undefined>; fallback: ReactNode }) {
  const [config, setConfig] = useState<EmbeddedSignupConfig | null | "failed">(null);
  const [status, setStatus] = useState<WhatsAppLinkStatus | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [assets, setAssets] = useState<MetaSignupAssets | null>(null);
  const [pin, setPin] = useState("");
  const [launching, setLaunching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(null);
  const submittedRef = useRef(false);

  const reset = useCallback(() => {
    submittedRef.current = false;
    setCode(null);
    setAssets(null);
    setPin("");
    setLaunching(false);
    setSubmitting(false);
  }, []);

  const refreshStatus = useCallback(async () => {
    const token = await getToken();
    if (!token) return;
    setStatus(await getWhatsAppLinkStatus(token, agentId));
  }, [agentId, getToken]);

  useEffect(() => {
    let cancelled = false;
    setConfig(null);
    (async () => {
      try {
        const token = await getToken();
        if (!token) throw new Error("no session");
        const loaded = await getEmbeddedSignupConfig(token);
        if (cancelled) return;
        setConfig(loaded);
        if (loaded.enabled) await refreshStatus();
      } catch {
        if (!cancelled) setConfig("failed");
      }
    })();
    return () => { cancelled = true; };
  }, [agentId, getToken, refreshStatus]);

  useEffect(() => {
    setMessage(null);
    reset();
  }, [agentId, reset]);

  useEffect(() => {
    const onMetaMessage = (event: MessageEvent) => {
      if (!event.origin.endsWith("facebook.com")) return;
      let data: MetaMessage | undefined;
      try { data = typeof event.data === "string" ? JSON.parse(event.data) : event.data; } catch { return; }
      if (data?.type !== "WA_EMBEDDED_SIGNUP") return;
      if (data.event?.startsWith("FINISH") && data.data?.phone_number_id && data.data?.waba_id) {
        setAssets(data.data);
        return;
      }
      if (data.event === "CANCEL") {
        reset();
        setMessage({ tone: "info", text: getMetaSignupCancellationMessage(data.data?.error_message) });
      }
    };
    window.addEventListener("message", onMetaMessage);
    return () => window.removeEventListener("message", onMetaMessage);
  }, [reset]);

  if (config === null) return <div className="rounded-2xl border border-white/10 bg-slate-950/35 p-4 text-sm text-slate-300"><Loader2 className="ml-2 inline h-4 w-4 animate-spin" />جارٍ فحص حالة ربط WhatsApp…</div>;
  if (config === "failed" || !config.enabled) return <>{fallback}</>;

  const enabledConfig = config;

  const launch = async () => {
    setMessage(null);
    try {
      reset();
      setLaunching(true);
      await loadFacebookSdk();
      const sdk = getFacebookSdk();
      if (!sdk) throw new Error("Meta SDK غير جاهز");
      sdk.init({ appId: enabledConfig.appId, autoLogAppEvents: true, xfbml: true, version: enabledConfig.graphApiVersion });
      sdk.login(response => {
        setLaunching(false);
        const sessionCode = response.authResponse?.code;
        if (!sessionCode) return setMessage({ tone: "info", text: "لم تكتمل جلسة Meta. تأكد من حالة التطبيق ثم حاول مجدداً." });
        setCode(sessionCode);
      }, {
        config_id: enabledConfig.configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {} },
      });
    } catch (error) {
      setLaunching(false);
      setMessage({ tone: "error", text: getMetaSignupFailureMessage(error) });
    }
  };

  const complete = async () => {
    if (!canCompleteMetaSignup(code, assets, pin) || submittedRef.current) return;
    submittedRef.current = true;
    setSubmitting(true);
    setMessage(null);
    try {
      const token = await getToken();
      if (!token) throw new Error("انتهت جلسة الدخول. سجّل الدخول من جديد.");
      const result = await completeEmbeddedWhatsApp(token, agentId, { code: code!, pin, assets: assets! });
      reset();
      setMessage({ tone: "ok", text: result.displayPhoneNumber ? `تم ربط الرقم ${result.displayPhoneNumber}. أضف وسيلة دفع في WhatsApp Manager لإكمال التشغيل.` : "تم ربط حساب WhatsApp. أضف وسيلة الدفع في WhatsApp Manager لإكمال التشغيل." });
      await refreshStatus();
    } catch (error) {
      submittedRef.current = false;
      setSubmitting(false);
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "تعذر إكمال الربط." });
    }
  };

  const disconnect = async () => {
    if (!window.confirm("سيتوقف الوكيل عن الرد على هذا الرقم. هل تريد فصله؟")) return;
    try {
      const token = await getToken();
      if (!token) throw new Error("انتهت جلسة الدخول. سجّل الدخول من جديد.");
      await disconnectEmbeddedWhatsApp(token, agentId);
      setMessage({ tone: "ok", text: "تم فصل الرقم." });
      await refreshStatus();
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "تعذر فصل الرقم." });
    }
  };

  const linked = status?.linked ? status : null;
  const info = linked ? getWhatsAppEmbeddedStatus({ phoneNumberId: linked.phoneNumberId, displayPhoneNumber: linked.displayPhoneNumber, verifiedName: linked.verifiedName, qualityRating: linked.qualityRating, setupStatus: linked.setupStatus as never }, true) : null;
  const readyForPin = isMetaSignupReadyForPin(code, assets);
  const tone = message?.tone === "ok" ? "border-lime-300/20 bg-lime-300/10 text-lime-50" : message?.tone === "error" ? "border-rose-300/20 bg-rose-300/10 text-rose-100" : "border-white/10 bg-white/5 text-slate-200";

  return (
    <div data-testid="whatsapp-connect" className="rounded-2xl border border-lime-300/25 bg-lime-300/[0.08] p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-bold text-lime-100">ربط WhatsApp</p>
          <p className="mt-1 text-xs font-bold text-lime-200">{linked ? info?.cardStatus : "غير متصل"}</p>
        </div>
        <span className="rounded-full border border-lime-200/20 px-2 py-1 text-[11px] text-lime-100">{linked?.source === "manual" ? "ربط يدوي" : "ربط ذاتي عبر Meta"}</span>
      </div>

      {linked ? (
        <div className="mt-3 space-y-2 text-sm leading-6 text-slate-200">
          <p dir="ltr" className="font-semibold text-white">{linked.displayPhoneNumber || linked.phoneNumberId}{linked.verifiedName ? ` · ${linked.verifiedName}` : ""}</p>
          {info?.qualityStatus && <p className="text-xs text-slate-300">{info.qualityStatus}</p>}
          {info?.billingStatus && <p className="text-xs text-amber-200">{info.billingStatus}</p>}
          {linked.source === "manual" ? (
            <p className="text-xs text-slate-300">هذا الوكيل مربوط برقم أضافه فريق Neon يدوياً. لا يمكن استبداله من هنا حتى لا ينقطع الرد. لربط رقم جديد استخدم وكيلاً آخر.</p>
          ) : (
            <Button type="button" variant="outline" onClick={() => void disconnect()} className="border-rose-300/30 text-rose-100 hover:bg-rose-300/10">فصل الرقم</Button>
          )}
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <p className="text-sm leading-6 text-slate-200">اربط رقم WhatsApp Business الخاص بك بنفسك: تسجّل الدخول إلى Meta، تختار حسابك ورقمك، ثم تُدخل رمز أمان من 6 أرقام. لا تحتاج إلى نسخ أي مفتاح.</p>
          {!readyForPin && (
            <Button type="button" onClick={() => void launch()} disabled={launching} className="bg-cyan-300 text-slate-950 hover:bg-cyan-200">
              {launching ? <><Loader2 className="ml-2 h-4 w-4 animate-spin" />جارٍ فتح Meta…</> : <><ShieldCheck className="ml-2 h-4 w-4" />ربط WhatsApp مع Meta</>}
            </Button>
          )}
          {readyForPin && (
            <div className="space-y-2">
              <label htmlFor="whatsapp-pin" className="block text-xs font-bold text-lime-100">رمز أمان WhatsApp (6 أرقام تختارها أنت)</label>
              <input id="whatsapp-pin" dir="ltr" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={event => setPin(event.target.value.replace(/\D/g, "").slice(0, 6))} className="h-10 w-40 rounded-xl border border-white/15 bg-white/10 px-3 text-center text-white outline-none" />
              <div className="flex flex-wrap gap-2">
                <Button type="button" onClick={() => void complete()} disabled={!canCompleteMetaSignup(code, assets, pin) || submitting} className="bg-lime-300 text-slate-950 hover:bg-lime-200">
                  {submitting ? <><Loader2 className="ml-2 h-4 w-4 animate-spin" />جارٍ إكمال الربط…</> : "أكمل الربط"}
                </Button>
                <Button type="button" variant="outline" onClick={reset} disabled={submitting} className="border-white/15 text-slate-200 hover:bg-white/10">إلغاء</Button>
              </div>
            </div>
          )}
        </div>
      )}

      {message && <p role="status" className={`mt-3 rounded-xl border p-3 text-xs leading-6 ${tone}`}>{message.text}</p>}
    </div>
  );
}

import { completeWithIndependentClaude, type IndependentClaudeMessage } from "./claude";
import { getIndependentAgentInTenant, listIndependentKnowledgeForAgent, type IndependentAgent, type IndependentKnowledgeItem } from "./agentRepository";
import { getIndependentPostgresPool } from "./postgres";
import { resolveIndependentWorkspaceSession, type IndependentRuntimeDependencies } from "./runtime";

type IndependentChatDependencies = Pick<IndependentRuntimeDependencies, "createContext"> & {
  getPool: typeof getIndependentPostgresPool;
  getAgent: typeof getIndependentAgentInTenant;
  getKnowledge: typeof listIndependentKnowledgeForAgent;
  complete: (request: { system: string; messages: IndependentClaudeMessage[]; maxTokens: number }) => Promise<string>;
};

const defaultDependencies: IndependentChatDependencies = {
  createContext: async authorization => {
    const { createIndependentRequestContext } = await import("./context");
    return createIndependentRequestContext(authorization);
  },
  getPool: getIndependentPostgresPool,
  getAgent: getIndependentAgentInTenant,
  getKnowledge: listIndependentKnowledgeForAgent,
  complete: completeWithIndependentClaude,
};

/**
 * The prompt below is written in Arabic, so without an explicit rule the model answers in Arabic
 * whatever language the customer used. "ar" / "en" are fixed by the agent's setting; any other value
 * (the default is "bilingual") follows the customer's latest message.
 */
export function replyLanguageInstruction(language: string | null | undefined, message: string) {
  if (language === "ar") return "LANGUAGE REQUIREMENT: Always answer in Arabic, even if the customer writes in another language. Do not add a translation unless asked.";
  if (language === "en") return "LANGUAGE REQUIREMENT: Always answer in English, even if the customer writes in another language. Do not add a translation unless asked.";
  if (/[؀-ۿ]/.test(message)) {
    return "LANGUAGE REQUIREMENT: The customer's latest message is in Arabic. Answer entirely in Arabic, even if the knowledge base is in English. Do not add a translation unless asked.";
  }
  return "LANGUAGE REQUIREMENT: The customer's latest message is not in Arabic. Answer in the language of that message (English if it is unclear), even if the knowledge base is in Arabic. If it is Arabic written in Latin letters (Arabizi), answer in Arabic script. Do not add a translation unless asked.";
}

function systemPrompt(agent: IndependentAgent, knowledge: IndependentKnowledgeItem[], message: string) {
  const knowledgeContext = knowledge.length
    ? knowledge.map(item => `- ${item.title}: ${item.content}`).join("\n")
    : "لا توجد معلومات معرفة معتمدة بعد. اطلب تفاصيل إضافية أو حوّل العميل إلى الفريق عند الحاجة.";
  return [
    // The agent speaks for the customer's company, never for the platform that hosts it.
    `أنت ${agent.name}، وكيل خدمة عملاء رسمي يتحدث باسم ${agent.name}.`,
    agent.description?.trim() ? `نبذة عن الشركة: ${agent.description.trim()}` : "",
    agent.persona || "أجب بوضوح وود واحترام.",
    agent.decisionRules || "لا تخترع حقائق أو أسعاراً أو مواعيد. استخدم قاعدة المعرفة فقط.",
    "إذا لم تتوفر إجابة موثوقة، اشرح ذلك بإيجاز واقترح التواصل مع الفريق.",
    // Replies are shown as plain text in the widget and on WhatsApp, which do not render Markdown.
    "أجب عن سؤال العميل مباشرة وبإيجاز، ولا تضف معلومات لم يسأل عنها (مثل أرقام التواصل أو تفاصيل أخرى) إلا إذا طلبها أو كنت ستحوّله إلى الفريق.",
    "اكتب نصاً عادياً فقط بلا تنسيق Markdown: لا تستخدم ** ولا # ولا الجداول ولا الرموز الزخرفية.",
    "قاعدة المعرفة المعتمدة:",
    knowledgeContext,
    replyLanguageInstruction(agent.language, message),
  ].filter(Boolean).join("\n\n");
}

export async function generateIndependentAgentReplyForTenant(
  tenantId: number,
  input: { agentId: number; message: string; history?: IndependentClaudeMessage[] },
  dependencies: Omit<IndependentChatDependencies, "createContext"> = defaultDependencies,
) {
  const pool = dependencies.getPool();
  if (!pool) return { kind: "unavailable" as const };
  const agent = await dependencies.getAgent(pool, tenantId, input.agentId);
  if (!agent || agent.status !== "active") return { kind: "not-found" as const };
  const knowledge = await dependencies.getKnowledge(pool, tenantId, agent.id);
  const history = (input.history ?? []).filter(item => item.role === "user" || item.role === "assistant").slice(-10);
  let reply: string;
  try {
    reply = await dependencies.complete({
      system: systemPrompt(agent, knowledge, input.message),
      messages: [...history, { role: "user", content: input.message }],
      maxTokens: 800,
    });
  } catch (error) {
    console.error("[Independent Claude] Falling back after completion failure", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    reply = "أستطيع مساعدتك، لكن خدمة الذكاء الاصطناعي مشغولة مؤقتاً. حاول إرسال طلبك مرة أخرى، أو استخدم خيار «التحدث مع موظف» ليتابع فريق الشركة طلبك.";
  }
  return { kind: "success" as const, reply, agentId: agent.id };
}

export async function generateIndependentAgentReply(
  authorization: string | undefined,
  input: { agentId: number; message: string; history?: IndependentClaudeMessage[] },
  dependencies: IndependentChatDependencies = defaultDependencies,
) {
  const session = await resolveIndependentWorkspaceSession(authorization, dependencies);
  const pool = dependencies.getPool();
  if (!session || !pool) return { kind: "unauthorized" as const };

  return generateIndependentAgentReplyForTenant(session.workspace.id, input, dependencies);
}

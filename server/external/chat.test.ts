import { describe, expect, it, vi } from "vitest";
import { generateIndependentAgentReply, replyLanguageInstruction } from "./chat";

const user = { id: 5, openId: "neon-user", supabaseUserId: "id", email: null, name: "Neon", role: "admin" as const };
const workspace = { id: 9, ownerId: 5, name: "Neon Workspace", slug: "neon-5" };
const pool = { query: vi.fn() } as never;
const agent = {
  id: 11, tenantId: 9, name: "Neon Concierge", description: null, persona: "كن ودوداً.", tone: "friendly", language: "bilingual", llmModel: "claude-haiku-4-5", decisionRules: null, fallbackMessage: null, escalationKeyword: "human", capabilitiesJson: null, status: "active" as const, createdAt: new Date(), updatedAt: new Date(),
};

function dependencies(overrides: Record<string, unknown> = {}) {
  return {
    createContext: vi.fn().mockResolvedValue({ identity: { supabaseUserId: "id", email: null, name: null }, user, workspace }),
    getPool: () => pool,
    getAgent: vi.fn().mockResolvedValue(agent),
    getKnowledge: vi.fn().mockResolvedValue([{ id: 2, agentId: 11, tenantId: 9, title: "الخدمة", content: "نساعد العملاء في تجربة Neon.", category: "FAQ", sourceUrl: null, sourceTitle: null, sourceFetchedAt: null, createdAt: new Date(), updatedAt: new Date() }]),
    complete: vi.fn().mockResolvedValue("أهلاً، كيف أساعدك؟"),
    ...overrides,
  } as never;
}

describe("independent agent chat", () => {
  it("builds a Claude request from the authenticated workspace agent and its knowledge", async () => {
    const deps = dependencies();
    const result = await generateIndependentAgentReply("Bearer token", { agentId: 11, message: "ما هي الخدمة؟" }, deps);

    expect(result).toEqual({ kind: "success", reply: "أهلاً، كيف أساعدك؟", agentId: 11 });
    expect(deps.getAgent).toHaveBeenCalledWith(pool, 9, 11);
    expect(deps.getKnowledge).toHaveBeenCalledWith(pool, 9, 11);
    expect(deps.complete).toHaveBeenCalledWith(expect.objectContaining({
      system: expect.stringContaining("نساعد العملاء في تجربة Neon."),
      messages: [{ role: "user", content: "ما هي الخدمة؟" }],
      maxTokens: 800,
    }));
  });

  it("speaks as the customer's company and includes its description, never the hosting platform", async () => {
    const deps = dependencies({
      getAgent: vi.fn().mockResolvedValue({ ...agent, name: "Oman Drive", description: "  شركة مختصة بتأجير السيارات وخدمات النقل المبرد  " }),
    });
    await generateIndependentAgentReply("Bearer token", { agentId: 11, message: "مرحبا" }, deps);

    const system = (deps.complete as ReturnType<typeof vi.fn>).mock.calls[0][0].system as string;
    expect(system).toContain("أنت Oman Drive");
    expect(system).toContain("نبذة عن الشركة: شركة مختصة بتأجير السيارات وخدمات النقل المبرد");
    expect(system).not.toContain("Neon AI Agent Platform");
  });

  it("asks for short plain-text answers because the widget and WhatsApp do not render Markdown", async () => {
    const deps = dependencies();
    await generateIndependentAgentReply("Bearer token", { agentId: 11, message: "كم السعر؟" }, deps);

    const system = (deps.complete as ReturnType<typeof vi.fn>).mock.calls[0][0].system as string;
    expect(system).toContain("نصاً عادياً فقط بلا تنسيق Markdown");
    expect(system).toContain("مباشرة وبإيجاز");
  });

  it("omits the company line when the agent has no description", async () => {
    const deps = dependencies();
    await generateIndependentAgentReply("Bearer token", { agentId: 11, message: "مرحبا" }, deps);

    const system = (deps.complete as ReturnType<typeof vi.fn>).mock.calls[0][0].system as string;
    expect(system).not.toContain("نبذة عن الشركة");
    expect(system).not.toMatch(/\n\n\n/);
  });

  it("does not call Claude when no authenticated independent session exists", async () => {
    const deps = dependencies({ createContext: vi.fn().mockResolvedValue({ identity: undefined, user: undefined, workspace: undefined }) });
    const result = await generateIndependentAgentReply(undefined, { agentId: 11, message: "مرحبا" }, deps);

    expect(result).toEqual({ kind: "unauthorized" });
    expect(deps.complete).not.toHaveBeenCalled();
  });

  it("returns a truthful Arabic degraded reply when Claude is unavailable", async () => {
    const deps = dependencies({ complete: vi.fn().mockRejectedValue(new Error("timeout")) });
    const result = await generateIndependentAgentReply("Bearer token", { agentId: 11, message: "مرحبا" }, deps);

    expect(result.kind).toBe("success");
    expect(result.reply).toContain("مشغولة مؤقتاً");
    expect(result.reply).toContain("التحدث مع موظف");
  });

  it("does not call Claude for an inactive or foreign agent", async () => {
    const deps = dependencies({ getAgent: vi.fn().mockResolvedValue(undefined) });
    const result = await generateIndependentAgentReply("Bearer token", { agentId: 44, message: "مرحبا" }, deps);

    expect(result).toEqual({ kind: "not-found" });
    expect(deps.complete).not.toHaveBeenCalled();
  });

  async function systemFor(language: string, message: string) {
    const deps = dependencies({ getAgent: vi.fn().mockResolvedValue({ ...agent, language }) });
    await generateIndependentAgentReply("Bearer token", { agentId: 11, message }, deps);
    return (deps as unknown as { complete: { mock: { calls: Array<[{ system: string }]> } } }).complete.mock.calls[0][0].system;
  }

  it("answers an English customer in English when the agent is bilingual", async () => {
    const system = await systemFor("bilingual", "hi i want new agent to serve an office agent for real estate");
    expect(system).toContain("not in Arabic");
    expect(system).not.toContain("Always answer in Arabic");
  });

  it("answers an Arabic customer in Arabic when the agent is bilingual", async () => {
    const system = await systemFor("bilingual", "بدي وكيل جديد لمكتب عقارات");
    expect(system).toContain("latest message is in Arabic");
  });

  it("honours a fixed language setting whatever the customer writes", async () => {
    expect(await systemFor("ar", "hello there")).toContain("Always answer in Arabic");
    expect(await systemFor("en", "مرحبا")).toContain("Always answer in English");
  });

  it("keeps the language rule last so it is the freshest instruction", async () => {
    const system = await systemFor("bilingual", "hello");
    expect(system.trim().split("\n\n").pop()).toMatch(/^LANGUAGE REQUIREMENT/);
  });
});

describe("replyLanguageInstruction", () => {
  it("does not mistake digits or product names in an English message for Arabic", () => {
    expect(replyLanguageInstruction("bilingual", "I need 5 agents for 7 branches")).toContain("not in Arabic");
    expect(replyLanguageInstruction(undefined, "Do you support WhatsApp?")).toContain("not in Arabic");
  });

  it("treats an unset or unknown language like bilingual", () => {
    expect(replyLanguageInstruction(null, "مرحبا")).toContain("latest message is in Arabic");
    expect(replyLanguageInstruction("fr", "hello")).toContain("not in Arabic");
  });

  it("follows Arabic when the message mixes Arabic and English", () => {
    expect(replyLanguageInstruction("bilingual", "بدي agent لمكتبي")).toContain("latest message is in Arabic");
  });
});

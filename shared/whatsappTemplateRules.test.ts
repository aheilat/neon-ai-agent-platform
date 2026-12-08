import { describe, expect, it } from "vitest";
import { TEMPLATE_BODY_MAX_LENGTH, TEMPLATE_NAME_MAX_LENGTH, validateTemplateDraft } from "./whatsappTemplateRules";

const valid = { name: "order_update_1", category: "UTILITY", language: "ar", body: "تم استلام طلبك وسنوافيك بالتفاصيل قريباً." };

describe("validateTemplateDraft", () => {
  it("accepts a valid draft and trims it", () => {
    const result = validateTemplateDraft({ ...valid, name: "  order_update_1 ", body: "  نص  " });
    expect(result).toEqual({ ok: true, value: { name: "order_update_1", category: "UTILITY", language: "ar", body: "نص" } });
  });

  it.each(["Order", "order-update", "طلب", "order update", "ORDER_1"])("rejects the name %s", name => {
    const result = validateTemplateDraft({ ...valid, name });
    expect(result.ok).toBe(false);
  });

  it("rejects an empty or too long name and body", () => {
    expect(validateTemplateDraft({ ...valid, name: "" }).ok).toBe(false);
    expect(validateTemplateDraft({ ...valid, name: "a".repeat(TEMPLATE_NAME_MAX_LENGTH + 1) }).ok).toBe(false);
    expect(validateTemplateDraft({ ...valid, body: "   " }).ok).toBe(false);
    expect(validateTemplateDraft({ ...valid, body: "x".repeat(TEMPLATE_BODY_MAX_LENGTH + 1) }).ok).toBe(false);
    expect(validateTemplateDraft({ ...valid, name: "a".repeat(TEMPLATE_NAME_MAX_LENGTH) }).ok).toBe(true);
    expect(validateTemplateDraft({ ...valid, body: "x".repeat(TEMPLATE_BODY_MAX_LENGTH) }).ok).toBe(true);
  });

  it("only allows the supported categories and languages", () => {
    expect(validateTemplateDraft({ ...valid, category: "AUTHENTICATION" }).ok).toBe(false);
    expect(validateTemplateDraft({ ...valid, category: "marketing" }).ok).toBe(false);
    expect(validateTemplateDraft({ ...valid, category: "MARKETING" }).ok).toBe(true);
    expect(validateTemplateDraft({ ...valid, language: "fr" }).ok).toBe(false);
    expect(validateTemplateDraft({ ...valid, language: "en" }).ok).toBe(true);
  });

  it("refuses variables because their examples are not collected yet", () => {
    const result = validateTemplateDraft({ ...valid, body: "أهلاً {{1}}" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("المتغيرات");
  });

  it("reports every problem at once and rejects non-string input", () => {
    const result = validateTemplateDraft({ name: 5, category: null, language: undefined, body: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toHaveLength(4);
  });
});

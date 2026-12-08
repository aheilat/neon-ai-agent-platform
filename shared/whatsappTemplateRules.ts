/**
 * Rules for the message templates a customer can create from the platform.
 *
 * Source: Meta's template documentation — names are lowercase alphanumeric characters and
 * underscores (max 512), the body is limited to 1024 characters. Templates with variables need an
 * `example` for every variable, which this first version does not collect, so variables are refused
 * here with a clear message instead of failing later at Meta.
 */
export const TEMPLATE_CATEGORIES = ["UTILITY", "MARKETING"] as const;
export const TEMPLATE_LANGUAGES = ["ar", "en"] as const;
export const TEMPLATE_NAME_MAX_LENGTH = 512;
export const TEMPLATE_BODY_MAX_LENGTH = 1024;

export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];
export type TemplateLanguage = (typeof TEMPLATE_LANGUAGES)[number];
export type TemplateDraft = { name: string; category: TemplateCategory; language: TemplateLanguage; body: string };
export type TemplateDraftResult = { ok: true; value: TemplateDraft } | { ok: false; errors: string[] };

export function validateTemplateDraft(input: { name?: unknown; category?: unknown; language?: unknown; body?: unknown }): TemplateDraftResult {
  const errors: string[] = [];
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const body = typeof input.body === "string" ? input.body.trim() : "";

  if (!name) errors.push("اسم القالب مطلوب.");
  else if (name.length > TEMPLATE_NAME_MAX_LENGTH) errors.push(`اسم القالب لا يتجاوز ${TEMPLATE_NAME_MAX_LENGTH} حرفاً.`);
  else if (!/^[a-z0-9_]+$/.test(name)) errors.push("اسم القالب يقبل أحرفاً إنجليزية صغيرة وأرقاماً وشرطة سفلية (_) فقط.");

  if (!TEMPLATE_CATEGORIES.includes(input.category as TemplateCategory)) errors.push("تصنيف القالب يجب أن يكون خدمي (UTILITY) أو تسويقي (MARKETING).");
  if (!TEMPLATE_LANGUAGES.includes(input.language as TemplateLanguage)) errors.push("لغة القالب يجب أن تكون العربية (ar) أو الإنجليزية (en).");

  if (!body) errors.push("نص القالب مطلوب.");
  else if (body.length > TEMPLATE_BODY_MAX_LENGTH) errors.push(`نص القالب لا يتجاوز ${TEMPLATE_BODY_MAX_LENGTH} حرفاً.`);
  else if (/\{\{|\}\}/.test(body)) errors.push("القوالب ذات المتغيرات ({{1}}) غير مدعومة هنا بعد. اكتب نصاً ثابتاً، أو أنشئها من WhatsApp Manager.");

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { name, category: input.category as TemplateCategory, language: input.language as TemplateLanguage, body } };
}

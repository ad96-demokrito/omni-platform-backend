import {
  asString,
  CAROUSEL_BODY_MAX as BODY_MAX,
  findComponent,
  hasCarousel,
  isRecord,
  validateButton,
  validateCarouselTemplate,
} from "./carousel-template";

/**
 * Meta's rules for a new template, checked before anything is uploaded or submitted. The web form applies the same
 * rules (frontend/src/utils/template-rules.ts): keep both in step.
 */
const NAME_PATTERN = /^[a-z0-9_]{1,512}$/;
const LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Z]{2,3})?$/;
const SHORT_TEXT_MAX = 60;
const COPY_CODE_MAX = 20;
const MAX_BUTTONS = 10;
const BUTTON_LIMITS: Record<string, number> = { QUICK_REPLY: 10, URL: 2, PHONE_NUMBER: 1, COPY_CODE: 1 };
const COMPONENT_TYPES = ["HEADER", "BODY", "FOOTER", "BUTTONS", "CAROUSEL"];
const MEDIA_FORMATS = ["IMAGE", "VIDEO", "DOCUMENT"];

const placeholders = (text: string): string[] =>
  Array.from(new Set(Array.from(text.matchAll(/\{\{([^{}]*)\}\}/g), (match) => match[1])));

const isFilledRow = (row: unknown, length: number): boolean =>
  Array.isArray(row) && row.length === length && row.every((value) => asString(value).trim());

function validateBody(body: Record<string, unknown> | undefined): string | null {
  const text = asString(body?.text).trim();
  if (!text) return "Body text is required.";
  if (text.length > BODY_MAX) return `Body text must be ${BODY_MAX} characters or fewer.`;

  const variables = placeholders(text);
  if (variables.some((variable) => !/^\d+$/.test(variable))) return "Variables must be numbers, such as {{1}}.";
  const numbers = variables.map(Number).sort((a, b) => a - b);
  if (numbers.some((number, i) => number !== i + 1)) return "Variables must be numbered {{1}}, {{2}}, … without gaps.";
  if (/^\{\{\d+\}\}/.test(text) || /\{\{\d+\}\}$/.test(text)) {
    return "The body text cannot start or end with a variable. Add a word or punctuation mark.";
  }
  const example = isRecord(body?.example) ? body.example : {};
  const samples: unknown = Array.isArray(example.body_text) ? example.body_text[0] : undefined;
  if (variables.length > 0 && !isFilledRow(samples, variables.length)) {
    return "Provide a sample value for every variable in the body.";
  }
  return null;
}

function validateHeader(header: Record<string, unknown>): string | null {
  const format = asString(header.format) || "TEXT";
  const example = isRecord(header.example) ? header.example : {};
  if (MEDIA_FORMATS.includes(format)) {
    const handle: unknown = Array.isArray(example.header_handle) ? example.header_handle[0] : undefined;
    return header.mediaStorageKey || asString(handle).trim() ? null : `Upload a sample ${format.toLowerCase()} for the header.`;
  }
  if (format !== "TEXT") return "The header must be text, an image, a video or a document.";

  const text = asString(header.text).trim();
  if (!text) return "Header text is required.";
  if (text.length > SHORT_TEXT_MAX) return `Header text must be ${SHORT_TEXT_MAX} characters or fewer.`;
  const variables = placeholders(text);
  if (variables.length > 1 || (variables.length === 1 && variables[0] !== "1")) {
    return "The header supports one variable, {{1}}.";
  }
  if (variables.length === 1 && !isFilledRow(example.header_text, 1)) {
    return "Provide a sample value for the variable in the header.";
  }
  return null;
}

function validateFooter(footer: Record<string, unknown>): string | null {
  const text = asString(footer.text).trim();
  if (!text) return "Footer text is required.";
  if (text.length > SHORT_TEXT_MAX) return `Footer text must be ${SHORT_TEXT_MAX} characters or fewer.`;
  return text.includes("{{") ? "The footer cannot contain variables." : null;
}

function validateButtons(component: Record<string, unknown>): string | null {
  const buttons: unknown[] = Array.isArray(component.buttons) ? component.buttons : [];
  if (buttons.length === 0 || buttons.length > MAX_BUTTONS) return `Add 1 to ${MAX_BUTTONS} buttons.`;

  for (const [i, button] of buttons.entries()) {
    const label = `Button ${i + 1}`;
    if (isRecord(button) && button.type === "COPY_CODE") {
      const example: unknown = Array.isArray(button.example) ? button.example[0] : button.example;
      const code = asString(button.code ?? example).trim();
      if (!code || code.length > COPY_CODE_MAX) return `${label}: enter a code of ${COPY_CODE_MAX} characters or fewer.`;
      continue;
    }
    const problem = validateButton(button, label);
    if (problem) return problem;
  }

  const types = buttons.map((button) => asString((button as Record<string, unknown>).type));
  for (const [type, limit] of Object.entries(BUTTON_LIMITS)) {
    if (types.filter((other) => other === type).length > limit) {
      return `A template can have at most ${limit} ${type.toLowerCase().replace("_", " ")} button${limit > 1 ? "s" : ""}.`;
    }
  }
  const replies = types.filter((type) => type === "QUICK_REPLY").length;
  if (replies > 0 && types.lastIndexOf("QUICK_REPLY") - types.indexOf("QUICK_REPLY") + 1 !== replies) {
    return "Quick reply buttons must be next to each other.";
  }
  return null;
}

/** Returns what is wrong with a new template, written for a person, or null. Input is untrusted JSON. */
export function validateTemplate(input: {
  name: unknown;
  language: unknown;
  category: unknown;
  components: unknown;
}): string | null {
  const { name, language, category, components } = input;
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    return "The template name can only contain lowercase letters, numbers and underscores (at most 512).";
  }
  if (typeof language !== "string" || !LANGUAGE_PATTERN.test(language)) return "Choose a valid language.";
  if (category === "AUTHENTICATION") {
    return "Authentication templates cannot be created here. Create them in WhatsApp Manager.";
  }
  if (category !== "MARKETING" && category !== "UTILITY") return "The category must be MARKETING or UTILITY.";
  if (!Array.isArray(components)) return "The template has no content.";

  const types = components.map((component: unknown) => (isRecord(component) ? asString(component.type) : ""));
  if (types.some((type) => !COMPONENT_TYPES.includes(type)) || new Set(types).size !== types.length) {
    return "The template has an unknown or repeated part.";
  }

  const bodyProblem = validateBody(findComponent(components, "BODY"));
  if (bodyProblem) return bodyProblem;
  if (hasCarousel(components)) return validateCarouselTemplate(category, components);

  const header = findComponent(components, "HEADER");
  const footer = findComponent(components, "FOOTER");
  const buttons = findComponent(components, "BUTTONS");
  return (
    (header && validateHeader(header)) || (footer && validateFooter(footer)) || (buttons && validateButtons(buttons)) || null
  );
}

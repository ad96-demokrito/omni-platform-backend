import type { CarouselCardInput } from "../channels/carousel-send";
import { normalizeButtonValues, type TemplateButtonValue } from "../channels/template-button-values";
import { isSafeMediaKey } from "../media/media.service";

export interface BroadcastDefinition {
  text?: string; // supports {{name}} interpolation against the contact's name
  flowId?: string; // If set, this broadcast runs a Visual Flow for each recipient
  tags?: string[]; // Tag filter used to generate recipient list
  templateName?: string;
  templateLanguage?: string;
  templateParams?: Record<string, string>;
  headerType?: "TEXT" | "IMAGE" | "DOCUMENT" | "VIDEO";
  headerValue?: string;
  mediaStorageKey?: string;
  filename?: string;
  buttonParams?: TemplateButtonValue[];
  /** Per-card media, variables and button params for a media-card carousel template. */
  carouselCards?: CarouselCardInput[];
}

export interface FlowCampaignDefinition {
  flowId: string; // Flow ID from the visual flow builder
  tags?: string[];
}

/** An approved WhatsApp template and the values to fill it with; values can use {{name}} or {{name|there}}. */
export interface TemplateMessage {
  name: string;
  language?: string;
  /** Body values by variable number: { "1": "{{name|there}}" } */
  params?: Record<string, string>;
  headerType?: "TEXT" | "IMAGE" | "DOCUMENT" | "VIDEO";
  headerValue?: string;
  mediaStorageKey?: string;
  filename?: string;
  buttonParams?: TemplateButtonValue[];
  carouselCards?: CarouselCardInput[];
}

/** Holds either `text` or `template`. WhatsApp drips can only be launched with templates. */
export interface DripStep {
  delayHours: number; // hours after the PREVIOUS step (0 for the first step = send immediately)
  text?: string;
  template?: TemplateMessage;
}

export interface DripDefinition {
  steps: DripStep[];
}

export const DRIP_MAX_STEPS = 50;
export const DRIP_MAX_DELAY_HOURS = 24 * 365;
export const DRIP_MAX_TEXT_LENGTH = 4096;
const MAX_TEMPLATE_PARAMS = 50;
const MAX_TEMPLATE_VALUE_LENGTH = 1024;
const TEMPLATE_NAME_PATTERN = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Za-z0-9]{2,4})?$/;
const HEADER_TYPES = ["TEXT", "IMAGE", "DOCUMENT", "VIDEO"] as const;

const isText = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" && value.length <= maxLength;

/** Validates a template and its values, without carousel cards. Whether Meta approved it is checked at launch. */
export function normalizeTemplateMessage(raw: unknown): TemplateMessage | { error: string } {
  if (typeof raw !== "object" || raw === null) return { error: "has an invalid template" };
  const { name, language, params, headerType, headerValue, mediaStorageKey, filename, buttonParams } =
    raw as Record<string, unknown>;
  if (typeof name !== "string" || !TEMPLATE_NAME_PATTERN.test(name)) return { error: "has an invalid template name" };
  if (typeof language !== "string" || !TEMPLATE_LANGUAGE_PATTERN.test(language)) {
    return { error: "has an invalid template language" };
  }

  const template: TemplateMessage = { name, language };
  if (params !== undefined) {
    const entries = typeof params === "object" && params !== null ? Object.entries(params) : null;
    if (
      !entries ||
      entries.length > MAX_TEMPLATE_PARAMS ||
      !entries.every(([key, value]) => /^\d{1,2}$/.test(key) && isText(value, MAX_TEMPLATE_VALUE_LENGTH))
    ) {
      return { error: "has invalid template values" };
    }
    template.params = Object.fromEntries(entries) as Record<string, string>;
  }
  if (headerType !== undefined) {
    if (!(HEADER_TYPES as readonly unknown[]).includes(headerType)) return { error: "has an invalid header type" };
    template.headerType = headerType as TemplateMessage["headerType"];
  }
  if (headerValue !== undefined) {
    if (!isText(headerValue, 2000)) return { error: "has an invalid header" };
    template.headerValue = headerValue;
  }
  if (mediaStorageKey !== undefined) {
    if (!isSafeMediaKey(mediaStorageKey)) return { error: "has an invalid media reference" };
    template.mediaStorageKey = mediaStorageKey as string;
  }
  if (filename !== undefined) {
    if (!isText(filename, 255)) return { error: "has an invalid file name" };
    template.filename = filename;
  }
  try {
    const values = normalizeButtonValues(buttonParams);
    if (values) template.buttonParams = values;
  } catch (err) {
    return { error: `is invalid: ${(err as Error).message}` };
  }
  return template;
}

/**
 * Validates drip steps from an API payload or a stored definition and reduces them to the
 * canonical `{ delayHours, text }` or `{ delayHours, template }` shape. The create form used to send the text under `message`,
 * so that legacy key is accepted and mapped to `text`.
 */
export function normalizeDripSteps(rawSteps: unknown): { steps: DripStep[] } | { error: string } {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { error: "drip definition requires a non-empty steps array" };
  }
  if (rawSteps.length > DRIP_MAX_STEPS) {
    return { error: `drip definition allows at most ${DRIP_MAX_STEPS} steps` };
  }

  const steps: DripStep[] = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const raw: unknown = rawSteps[i];
    const stepNumber = i + 1;
    if (typeof raw !== "object" || raw === null) {
      return { error: `Drip step ${stepNumber} is invalid` };
    }
    const { text, message, delayHours, template: rawTemplate } = raw as Record<string, unknown>;

    const body = typeof text === "string" ? text : typeof message === "string" ? message : "";
    if (rawTemplate === undefined && !body.trim()) {
      return { error: `Drip step ${stepNumber} needs message text` };
    }
    if (body.length > DRIP_MAX_TEXT_LENGTH) {
      return { error: `Drip step ${stepNumber} text must be at most ${DRIP_MAX_TEXT_LENGTH} characters` };
    }

    const delay = delayHours === undefined ? 0 : Number(delayHours);
    if (!Number.isFinite(delay) || delay < 0 || delay > DRIP_MAX_DELAY_HOURS) {
      return {
        error: `Drip step ${stepNumber} delayHours must be a number between 0 and ${DRIP_MAX_DELAY_HOURS}`,
      };
    }

    if (rawTemplate !== undefined) {
      const template = normalizeTemplateMessage(rawTemplate);
      if ("error" in template) return { error: `Drip step ${stepNumber} ${template.error}` };
      steps.push({ delayHours: delay, template });
    } else {
      steps.push({ delayHours: delay, text: body.trim() });
    }
  }
  return { steps };
}

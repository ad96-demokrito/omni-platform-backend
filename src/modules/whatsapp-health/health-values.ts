/**
 * Allow-lists, normalisers and "did it get worse?" rules for WhatsApp number and template health (plan/024).
 * Pure functions only: no database, no network. Everything that reaches the database or an alert has passed
 * through a normaliser here first, so a webhook cannot store arbitrary text in a health column.
 */

import type { MetaPhoneDetails } from "../whatsapp-onboarding/embedded-signup.service";
import type { PhoneHealthValues } from "./health-types";

/** Meta writes enum values as UPPER_SNAKE_CASE tokens. */
const ENUM_TOKEN = /^[A-Z0-9_]{1,40}$/;

const QUALITY_RATINGS = new Set(["GREEN", "YELLOW", "RED", "NA", "UNKNOWN"]);

/** Higher is worse. NA and UNKNOWN are not ranked: they carry no signal either way. */
const QUALITY_RANK: Record<string, number> = { GREEN: 0, YELLOW: 1, RED: 2 };

/** Messaging limit tiers, smallest first. A move towards the start is a downgrade. */
const TIER_ORDER = [
  "TIER_50",
  "TIER_250",
  "TIER_1K",
  "TIER_2K",
  "TIER_10K",
  "TIER_100K",
  "TIER_UNLIMITED",
];

/** Phone number statuses that mean the number cannot send normally. */
const BAD_PHONE_STATUSES = new Set(["FLAGGED", "RESTRICTED", "BANNED", "RATE_LIMITED", "DISCONNECTED"]);

/** Same list as an array, for SQL `= ANY($n)` in the platform overview. */
export const ATTENTION_PHONE_STATUSES: string[] = [...BAD_PHONE_STATUSES];

/** Display-name review outcomes that mean the new name was not accepted. */
const BAD_NAME_STATUSES = new Set(["DECLINED", "EXPIRED"]);

/** Template statuses that stop a template from being sent. */
const BAD_TEMPLATE_STATUSES = new Set(["REJECTED", "PAUSED", "DISABLED", "FLAGGED"]);

/** Account events that mean the WhatsApp Business Account has a problem. */
const BAD_ACCOUNT_EVENTS = new Set(["DISABLED_UPDATE", "ACCOUNT_VIOLATION", "ACCOUNT_RESTRICTION"]);

/** Maps Graph's phone number fields to our stored values, dropping anything that is not a known shape. */
export function phoneValuesFromMeta(details: MetaPhoneDetails): PhoneHealthValues {
  return {
    qualityRating: normalizeQuality(details.quality_rating),
    phoneStatus: normalizeToken(details.status),
    nameStatus: normalizeToken(details.name_status),
    codeVerificationStatus: normalizeToken(details.code_verification_status),
    messagingLimitTier: normalizeToken(details.messaging_limit_tier),
    throughputLevel: normalizeToken(details.throughput?.level),
    displayPhoneDigits: normalizeDigits(details.display_phone_number),
  };
}

export type PhoneHealthField =
  | "quality_rating"
  | "phone_status"
  | "name_status"
  | "code_verification_status"
  | "messaging_limit_tier"
  | "throughput_level";

export type TemplateHealthField = "status" | "quality_score" | "category";

/** An UPPER_SNAKE_CASE token, or null when the value is missing or not shaped like one. */
export function normalizeToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const token = value.trim().toUpperCase();
  return ENUM_TOKEN.test(token) ? token : null;
}

/** A quality rating or score (GREEN / YELLOW / RED / NA / UNKNOWN), or null. */
export function normalizeQuality(value: unknown): string | null {
  const token = normalizeToken(value);
  return token && QUALITY_RATINGS.has(token) ? token : null;
}

/** Digits of a phone number, used to match a webhook's display number to a channel. */
export function normalizeDigits(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const digits = String(value).replace(/\D/g, "");
  return digits.length >= 5 && digits.length <= 20 ? digits : null;
}

/** A query-string integer clamped into [min, max]; anything that is not a number falls back to `fallback`. */
export function boundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "string" || !/^-?\d{1,9}$/.test(raw)) return fallback;
  return Math.min(max, Math.max(min, Number.parseInt(raw, 10)));
}

/** Free text from Meta (rejection reasons, alert descriptions): trimmed, bounded, "NONE" treated as empty. */
export function normalizeReason(value: unknown, maxLength = 300): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.toUpperCase() === "NONE") return null;
  return text.slice(0, maxLength);
}

/** Last four digits only: enough for a person to recognise a number, never the whole number in logs or lists. */
export function maskDigits(digits: string | null | undefined): string | null {
  if (!digits) return null;
  return digits.length <= 4 ? digits : `…${digits.slice(-4)}`;
}

function qualityIsWorse(oldValue: string | null, newValue: string | null): boolean {
  const next = newValue ? QUALITY_RANK[newValue] : undefined;
  if (next === undefined) return false;
  const previous = oldValue ? QUALITY_RANK[oldValue] : undefined;
  // Nothing known before: only RED is worth an alert, not a first-seen YELLOW.
  if (previous === undefined) return newValue === "RED";
  return next > previous;
}

function tierIsWorse(oldValue: string | null, newValue: string | null): boolean {
  const previous = oldValue ? TIER_ORDER.indexOf(oldValue) : -1;
  const next = newValue ? TIER_ORDER.indexOf(newValue) : -1;
  return previous >= 0 && next >= 0 && next < previous;
}

export function isPhoneChangeWorse(
  field: PhoneHealthField,
  oldValue: string | null,
  newValue: string | null
): boolean {
  switch (field) {
    case "quality_rating":
      return qualityIsWorse(oldValue, newValue);
    case "phone_status":
      return Boolean(newValue && BAD_PHONE_STATUSES.has(newValue) && newValue !== oldValue);
    case "name_status":
      return Boolean(newValue && BAD_NAME_STATUSES.has(newValue) && newValue !== oldValue);
    case "messaging_limit_tier":
      return tierIsWorse(oldValue, newValue);
    default:
      return false;
  }
}

export function isTemplateChangeWorse(
  field: TemplateHealthField,
  oldValue: string | null,
  newValue: string | null
): boolean {
  switch (field) {
    case "quality_score":
      return qualityIsWorse(oldValue, newValue);
    case "status":
      return Boolean(newValue && BAD_TEMPLATE_STATUSES.has(newValue) && newValue !== oldValue);
    case "category":
      // Marketing messages cost more and have stricter limits, so a move to MARKETING is bad news.
      return newValue === "MARKETING" && Boolean(oldValue) && oldValue !== "MARKETING";
    default:
      return false;
  }
}

export function isAccountEventWorse(event: string | null): boolean {
  return Boolean(event && BAD_ACCOUNT_EVENTS.has(event));
}

/** `phone_number_quality_update` events that are bad news (the rating itself is read from Graph afterwards). */
export function isQualityEventWorse(event: string | null): boolean {
  return event === "DOWNGRADE" || event === "FLAGGED";
}

/** Maps a `message_template_status_update` event to the template status it leaves behind. */
export function templateStatusFromEvent(event: string | null): string | null {
  const token = normalizeToken(event);
  if (!token) return null;
  return token === "REINSTATED" ? "APPROVED" : token;
}

const FIELD_LABELS: Record<string, string> = {
  quality_rating: "quality rating",
  phone_status: "number status",
  name_status: "display name status",
  code_verification_status: "verification status",
  messaging_limit_tier: "messaging limit",
  throughput_level: "throughput",
  status: "status",
  quality_score: "quality score",
  category: "category",
  quality_event: "quality event",
  name_decision: "display name review",
  account_update: "account update",
  account_alert: "account alert",
};

export function labelForField(field: string): string {
  return FIELD_LABELS[field] ?? field;
}

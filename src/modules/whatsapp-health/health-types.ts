export type HealthSource = "webhook" | "reconcile" | "manual";

/** Health values of a number. A missing or null key means "not provided" and leaves the stored value alone. */
export interface PhoneHealthValues {
  qualityRating?: string | null;
  phoneStatus?: string | null;
  nameStatus?: string | null;
  codeVerificationStatus?: string | null;
  messagingLimitTier?: string | null;
  throughputLevel?: string | null;
  displayPhoneDigits?: string | null;
}

export type HealthSubjectType = "phone" | "template" | "account";

/** One value that changed (or one signal Meta sent). `worsened` drives alerts. */
export interface HealthChange {
  subjectType: HealthSubjectType;
  /** Template name for templates; null for the number or the account. */
  subjectName: string | null;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  worsened: boolean;
  reason?: string | null;
}

/** Where a change happened: always a tenant, normally a channel, and the WABA for template and account events. */
export interface HealthContext {
  tenantId: string;
  channelId: string | null;
  wabaId: string | null;
}

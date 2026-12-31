import bcrypt from "bcrypt";
import { hitRateLimit } from "../../middleware/rate-limit";
import { queryOne } from "../../db/pool";
import { decryptObject, encryptObject } from "../../utils/crypto";
import { httpError } from "../../utils/http-error";
import { generateTotpSecret, matchTotpStep } from "../../utils/totp";

const ISSUER = "Omni Platform Admin";
const MAX_CHECKS = 10;
const CHECK_WINDOW_SECONDS = 15 * 60;

interface StaffSecurity {
  id: string;
  email: string;
  password_hash: string;
  mfa_enabled: boolean;
  mfa_secret: string | null;
}

async function getStaffSecurity(staffId: string): Promise<StaffSecurity> {
  const staff = await queryOne<StaffSecurity>(
    "SELECT id, email, password_hash, mfa_enabled, mfa_secret FROM platform_users WHERE id = $1",
    [staffId]
  );
  if (!staff) throw httpError(404, "Platform staff member not found");
  return staff;
}

/** Counts a password or code check of one account, so neither can be guessed. */
async function limitChecks(staffId: string): Promise<void> {
  if (await hitRateLimit(`ratelimit:staff-check:${staffId}`, MAX_CHECKS, CHECK_WINDOW_SECONDS)) return;
  throw httpError(429, "Too many attempts. Please try again in 15 minutes.");
}

/** 400 and not 401: the person is signed in, and the admin console signs out on 401. */
export async function assertCurrentPassword(staffId: string, password: unknown): Promise<void> {
  if (typeof password !== "string" || !password) throw httpError(400, "Current password is required");
  await limitChecks(staffId);
  const staff = await getStaffSecurity(staffId);
  if (!(await bcrypt.compare(password, staff.password_hash))) throw httpError(400, "Current password is incorrect");
}

function readSecret(stored: string): string {
  const { secret } = decryptObject<{ secret?: unknown }>(JSON.parse(stored));
  // decryptObject returns the envelope itself when the encryption key has changed.
  if (typeof secret !== "string") throw new Error("The stored MFA key could not be decrypted");
  return secret;
}

function sealSecret(secret: string): string {
  const sealed = encryptObject({ secret });
  // encryptObject returns its input when encryption fails; never store that.
  if (sealed.__encrypted !== true) throw new Error("The MFA key could not be encrypted");
  return JSON.stringify(sealed);
}

/** Checks a code and uses it up: a code seen by someone else cannot be entered a second time. */
async function useCode(staff: StaffSecurity, code: unknown): Promise<boolean> {
  await limitChecks(staff.id);
  if (!staff.mfa_secret || typeof code !== "string") return false;
  const step = matchTotpStep(readSecret(staff.mfa_secret), code.replace(/\s/g, ""));
  if (step === null) return false;
  const used = await queryOne(
    `UPDATE platform_users SET mfa_last_step = $1
     WHERE id = $2 AND (mfa_last_step IS NULL OR mfa_last_step < $1) RETURNING id`,
    [step, staff.id]
  );
  return used !== null;
}

/** The second step of a login, called only after the password was right. */
export async function assertLoginCode(staffId: string, code: unknown): Promise<void> {
  const staff = await getStaffSecurity(staffId);
  if (!staff.mfa_enabled) return;
  if (code === undefined || code === null || code === "") {
    throw httpError(401, "Enter the code from your authenticator app", { code: "MFA_REQUIRED" });
  }
  if (!(await useCode(staff, code))) {
    throw httpError(401, "This code is not valid. Wait for a new one and try again.", { code: "MFA_INVALID" });
  }
}

/** Creates a key for the authenticator app. MFA is on only after `enableMfa` confirms a code from it. */
export async function startMfaSetup(
  staffId: string,
  currentPassword: unknown
): Promise<{ secret: string; otpauthUrl: string }> {
  await assertCurrentPassword(staffId, currentPassword);
  const secret = generateTotpSecret();
  const saved = await queryOne<{ email: string }>(
    `UPDATE platform_users SET mfa_secret = $1, mfa_last_step = NULL, updated_at = now()
     WHERE id = $2 AND NOT mfa_enabled RETURNING email`,
    [sealSecret(secret), staffId]
  );
  if (!saved) throw httpError(409, "Two-step sign-in is already on");
  const label = encodeURIComponent(`${ISSUER}:${saved.email}`);
  return { secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(ISSUER)}` };
}

export async function enableMfa(staffId: string, code: unknown): Promise<void> {
  const staff = await getStaffSecurity(staffId);
  if (staff.mfa_enabled) throw httpError(409, "Two-step sign-in is already on");
  if (!staff.mfa_secret) throw httpError(400, "Start the setup first");
  if (!(await useCode(staff, code))) throw httpError(400, "This code is not valid. Wait for a new one and try again.");
  await queryOne("UPDATE platform_users SET mfa_enabled = true, updated_at = now() WHERE id = $1", [staffId]);
}

/** Needs the password and a code, so a stolen session cannot turn protection off. */
export async function disableMfa(staffId: string, currentPassword: unknown, code: unknown): Promise<void> {
  await assertCurrentPassword(staffId, currentPassword);
  const staff = await getStaffSecurity(staffId);
  if (!staff.mfa_enabled) throw httpError(409, "Two-step sign-in is already off");
  if (!(await useCode(staff, code))) throw httpError(400, "This code is not valid. Wait for a new one and try again.");
  await clearMfa(staffId);
}

/** For a lost phone: a super admin turns MFA off for someone else. */
export async function resetStaffMfa(actorId: string, staffId: string): Promise<void> {
  if (actorId === staffId) throw httpError(400, "Turn off your own two-step sign-in under Account & security");
  await getStaffSecurity(staffId);
  await clearMfa(staffId);
}

async function clearMfa(staffId: string): Promise<void> {
  await queryOne(
    `UPDATE platform_users SET mfa_enabled = false, mfa_secret = NULL, mfa_last_step = NULL, updated_at = now()
     WHERE id = $1`,
    [staffId]
  );
}

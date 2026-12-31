import bcrypt from "bcrypt";
import { randomBytes } from "crypto";
import { queryOne } from "../../db/pool";
import { logPlatformAudit } from "../../middleware/platform-auth";
import { newSessionsValidFrom } from "../platform-auth/platform-auth.service";
import { createPlatformStaff } from "./platform-staff.service";

/** 24 characters, 144 random bits. */
const PASSWORD_BYTES = 18;
const BCRYPT_ROUNDS = 12;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface SuperAdminAccess {
  email: string;
  /** Shown once to the person running the command; only its hash is stored. */
  password: string;
}

/**
 * Creates a super admin, or with `reset` gives an existing one a new password, turns off two-step sign-in, ends its
 * logins and makes the account active again.
 * For the command line only: whoever can run it already has the database, so it must never be reachable over HTTP.
 */
export async function grantSuperAdminAccess(params: {
  email: string;
  name?: string;
  reset?: boolean;
}): Promise<SuperAdminAccess> {
  const email = params.email.trim();
  if (!EMAIL_PATTERN.test(email)) throw new Error("--email must be a valid email address");
  const password = randomBytes(PASSWORD_BYTES).toString("base64url");

  const existing = await queryOne<{ id: string; email: string; role: string }>(
    "SELECT id, email, role FROM platform_users WHERE lower(email) = lower($1)",
    [email]
  );

  if (params.reset) {
    if (!existing) throw new Error("No staff account has this email. Leave out --reset to create it.");
    if (existing.role !== "super_admin") throw new Error("This staff account is not a super admin.");
    await queryOne(
      `UPDATE platform_users
       SET password_hash = $1, status = 'active', sessions_valid_from = $2,
           mfa_enabled = false, mfa_secret = NULL, mfa_last_step = NULL, updated_at = now()
       WHERE id = $3`,
      [await bcrypt.hash(password, BCRYPT_ROUNDS), newSessionsValidFrom(), existing.id]
    );
    await recordGrant("staff.password_reset", existing);
    return { email: existing.email, password };
  }

  if (existing) throw new Error("This email already has a staff account. Add --reset to give it a new password.");
  if (!params.name?.trim()) throw new Error("--name is required");
  const created = await createPlatformStaff({ email, password, name: params.name, role: "super_admin" });
  await recordGrant("staff.create", created);
  return { email: created.email, password };
}

async function recordGrant(action: string, account: { id: string; email: string }): Promise<void> {
  await logPlatformAudit({
    platformUser: { id: account.id, email: account.email, role: "super_admin" },
    action,
    targetType: "platform_user",
    targetId: account.id,
    details: { source: "create:super-admin command" },
  });
}

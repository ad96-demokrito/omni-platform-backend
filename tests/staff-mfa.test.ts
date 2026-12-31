import { randomUUID } from "crypto";
import bcrypt from "bcrypt";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { query, queryOne } from "../src/db/pool";
import { ensureRedisConnected, redis } from "../src/db/redis";
import { grantSuperAdminAccess } from "../src/modules/platform-governance/super-admin-access";
import { sanitizeMeta } from "../src/utils/logger";
import { matchTotpStep, totpCode, totpStep } from "../src/utils/totp";
import { startApi, TestApi } from "./support/fixtures";

const PASSWORD = "first-password-1";
const AUTH = "/api/platform/auth";

let api: TestApi;
beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());
// Every login here comes from one address.
beforeEach(async () => {
  await ensureRedisConnected();
  for await (const key of redis.scanIterator({ MATCH: "ratelimit:staff-login:*" })) await redis.del(key);
});

interface Staff {
  id: string;
  email: string;
  auth: string;
}

const login = (email: string, password = PASSWORD, mfaToken?: string) =>
  api.request("POST", `${AUTH}/login`, { body: { email, password, mfaToken } });

async function signedInStaff(role = "support_agent"): Promise<Staff> {
  const email = `${randomUUID()}@example.test`;
  const row = await queryOne<{ id: string }>(
    "INSERT INTO platform_users (email, password_hash, name, role) VALUES ($1, $2, 'Staff', $3) RETURNING id",
    [email, await bcrypt.hash(PASSWORD, 4), role]
  );
  return { id: row!.id, email, auth: `Bearer ${(await login(email)).body.token}` };
}

const put = (staff: Staff, path: string, body: unknown) => api.request("PUT", `${AUTH}${path}`, { auth: staff.auth, body });

/** Codes work once, so each check in a test takes a later one: -1, 0, then +1 step from now. */
const codeAt = (secret: string, offset: number) => totpCode(secret, totpStep(Date.now()) + offset);

async function withMfa(role?: string): Promise<Staff & { secret: string }> {
  const staff = await signedInStaff(role);
  const { body } = await put(staff, "/mfa/setup", { currentPassword: PASSWORD });
  expect((await put(staff, "/mfa/enable", { mfaToken: codeAt(body.secret, -1) })).status).toBe(200);
  return { ...staff, secret: body.secret };
}

const auditActions = async (staffId: string) =>
  (
    await query<{ action: string }>("SELECT action FROM platform_audit_logs WHERE target_id = $1 ORDER BY created_at", [
      staffId,
    ])
  ).map((row) => row.action);

describe("one-time codes", () => {
  it("matches the values published in RFC 6238", () => {
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // "12345678901234567890"
    const published: Array<[number, string]> = [
      [59, "287082"],
      [1111111109, "081804"],
      [1234567890, "005924"],
      [20000000000, "353130"],
    ];
    for (const [seconds, code] of published) expect(totpCode(secret, totpStep(seconds * 1000))).toBe(code);
  });

  it("allows one step of clock drift and nothing more", () => {
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const now = 1_700_000_000_000;
    const match = (offset: number) => matchTotpStep(secret, totpCode(secret, totpStep(now) + offset), now);
    expect([-2, -1, 0, 1, 2].map((offset) => match(offset) !== null)).toEqual([false, true, true, true, false]);
  });
});

describe("two-step sign-in", () => {
  it("asks for the code only after the right password, and accepts each code once", async () => {
    const staff = await withMfa();
    const wrongPassword = await login(staff.email, "wrong-password", codeAt(staff.secret, 0));
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.error).toBe("Invalid platform credentials");

    const noCode = await login(staff.email);
    expect(noCode.status).toBe(401);
    expect(noCode.body.code).toBe("MFA_REQUIRED");
    expect(noCode.body.token).toBeUndefined();

    const code = codeAt(staff.secret, 0);
    expect((await login(staff.email, PASSWORD, code)).status).toBe(200);
    const again = await login(staff.email, PASSWORD, code);
    expect(again.status).toBe(401);
    expect(again.body.code).toBe("MFA_INVALID");
  });

  it("lets one of two simultaneous sign-ins with the same code in", async () => {
    const staff = await withMfa();
    const code = codeAt(staff.secret, 0);
    const results = await Promise.all([login(staff.email, PASSWORD, code), login(staff.email, PASSWORD, code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it("stops guessing after ten codes", async () => {
    const staff = await withMfa(); // setup and enable already used two checks
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++) statuses.push((await login(staff.email, PASSWORD, "abcdef")).status);
    expect(statuses).toEqual([...Array(8).fill(401), 429]);
    expect((await login(staff.email, PASSWORD, codeAt(staff.secret, 0))).status).toBe(429);
  });

  it("is not on until a code confirms the setup, and stores the key encrypted", async () => {
    const staff = await signedInStaff("finance");
    expect((await put(staff, "/mfa/enable", { mfaToken: "123456" })).status).toBe(400);
    expect((await put(staff, "/mfa/setup", { currentPassword: "wrong" })).status).toBe(400);
    expect((await put(staff, "/mfa/setup", {})).status).toBe(400);

    const { status, body } = await put(staff, "/mfa/setup", { currentPassword: PASSWORD });
    expect(status).toBe(200);
    expect(body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(body.otpauthUrl).toContain(`secret=${body.secret}`);
    const row = await queryOne("SELECT mfa_secret, mfa_enabled FROM platform_users WHERE id = $1", [staff.id]);
    expect(row.mfa_enabled).toBe(false);
    expect(row.mfa_secret).not.toContain(body.secret);
    expect((await login(staff.email)).status).toBe(200);

    expect((await put(staff, "/mfa/enable", { mfaToken: codeAt(body.secret, 0) })).status).toBe(200);
    expect((await put(staff, "/mfa/setup", { currentPassword: PASSWORD })).status).toBe(409);
    expect(await auditActions(staff.id)).toContain("staff.mfa_enabled");
  });

  it("needs the password and a code to turn off", async () => {
    const staff = await withMfa();
    expect((await put(staff, "/mfa/disable", { currentPassword: PASSWORD, mfaToken: "000" })).status).toBe(400);
    expect(
      (await put(staff, "/mfa/disable", { currentPassword: "wrong", mfaToken: codeAt(staff.secret, 0) })).status
    ).toBe(400);
    const off = { currentPassword: PASSWORD, mfaToken: codeAt(staff.secret, 0) };
    expect((await put(staff, "/mfa/disable", off)).status).toBe(200);
    expect((await login(staff.email)).status).toBe(200);
  });

  it("lets only a super admin reset it, and only for someone else", async () => {
    const staff = await withMfa();
    const admin = await signedInStaff("super_admin");
    const reset = (id: string, auth?: string) => api.request("PUT", `/api/platform/staff/${id}/mfa-reset`, { auth });
    expect((await reset(staff.id)).status).toBe(401);
    expect((await reset(staff.id, staff.auth)).status).toBe(403);
    expect((await reset(admin.id, admin.auth)).status).toBe(400);
    expect((await reset(randomUUID(), admin.auth)).status).toBe(404);
    expect((await reset("nope", admin.auth)).status).toBe(404);
    expect((await reset(staff.id, admin.auth)).status).toBe(200);
    expect((await login(staff.email)).status).toBe(200);
    expect(await auditActions(staff.id)).toContain("staff.mfa_reset");
  });

  it("limits sign-ins from one address", async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await login("nobody@example.test")).status;
    expect(last).toBe(429);
  });

  it("refuses requests without a login", async () => {
    for (const path of ["/mfa/setup", "/mfa/enable", "/mfa/disable", "/profile"]) {
      expect((await api.request("PUT", `${AUTH}${path}`, { body: {} })).status).toBe(401);
    }
  });
});

describe("changing the own password", () => {
  /** Tokens carry whole seconds, so a login from "before" needs an earlier second. */
  const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000) + 5));

  it("ends other logins, keeps this one through a new token, and replaces the password", async () => {
    const staff = await signedInStaff("finance");
    await nextSecond();
    const { status, body } = await put(staff, "/profile", { currentPassword: PASSWORD, newPassword: "second-password-2" });
    expect(status).toBe(200);

    expect((await api.request("GET", `${AUTH}/me`, { auth: staff.auth })).status).toBe(401);
    expect((await api.request("GET", `${AUTH}/me`, { auth: `Bearer ${body.token}` })).status).toBe(200);
    expect((await login(staff.email)).status).toBe(401);
    expect((await login(staff.email, "second-password-2")).status).toBe(200);
    expect(await auditActions(staff.id)).toContain("staff.password_changed");
  });

  it.each([
    [{ currentPassword: "wrong", newPassword: "second-password-2" }, "Current password is incorrect"],
    [{ newPassword: "second-password-2" }, "Current password is required"],
    [{ currentPassword: PASSWORD, newPassword: "short" }, "Platform passwords must be at least 10 characters long"],
    [{ currentPassword: PASSWORD, newPassword: "x".repeat(73) }, "The new password is too long"],
    [{ currentPassword: PASSWORD, newPassword: PASSWORD }, "The new password must be different"],
    [{ currentPassword: PASSWORD, newPassword: { a: 1 } }, "Platform passwords must be at least 10 characters long"],
  ])("refuses %j", async (body, message) => {
    const staff = await signedInStaff();
    const answer = await put(staff, "/profile", body);
    expect(answer.status).toBe(400);
    expect(answer.body.error).toBe(message);
    expect((await login(staff.email)).status).toBe(200);
  });

  it("still changes only the name, without a new token", async () => {
    const staff = await signedInStaff();
    const { status, body } = await put(staff, "/profile", { name: " New Name " });
    expect(status).toBe(200);
    expect(body.user.name).toBe("New Name");
    expect(body.token).toBeUndefined();
    expect((await api.request("GET", `${AUTH}/me`, { auth: staff.auth })).status).toBe(200);
  });
});

it("create:super-admin --reset also turns off MFA and ends old logins", async () => {
  const admin = await withMfa("super_admin");
  await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000) + 5));
  const { password } = await grantSuperAdminAccess({ email: admin.email, reset: true });
  expect((await login(admin.email, password)).status).toBe(200);
  expect((await api.request("GET", `${AUTH}/me`, { auth: admin.auth })).status).toBe(401);
});

it("writes nothing of a password or code to the logs", () => {
  const logged = JSON.stringify(sanitizeMeta({ currentPassword: "abcd-secret-yz", newPassword: "efgh-secret-wx", mfaToken: "123456" }));
  expect(logged).not.toMatch(/abcd|yz|efgh|wx|123456/);
});

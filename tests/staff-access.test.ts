import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import bcrypt from "bcrypt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query, queryOne } from "../src/db/pool";
import { grantSuperAdminAccess } from "../src/modules/platform-governance/super-admin-access";
import { startApi, TestApi } from "./support/fixtures";

const migration = (name: string): string => fs.readFileSync(path.resolve(__dirname, "../migrations", name), "utf-8");
const SEEDED_HASH = /\$2b\$12\$[./A-Za-z0-9]{53}/.exec(migration("012_platform_governance.sql"))![0];
const runMigration = () => query(migration("033_suspend_seeded_staff.sql"));

let api: TestApi;
beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());

const newEmail = () => `${randomUUID()}@example.test`;
const login = (email: string, password: string) =>
  api.request("POST", "/api/platform/auth/login", { body: { email, password } });
const account = (email: string) =>
  queryOne<{ id: string; status: string; password_hash: string; role: string }>(
    "SELECT id, status, password_hash, role FROM platform_users WHERE email = $1",
    [email]
  );
const addStaff = (email: string, hash: string, status = "active") =>
  query("INSERT INTO platform_users (email, password_hash, name, role, status) VALUES ($1, $2, 'S', 'super_admin', $3)", [
    email,
    hash,
    status,
  ]);

describe("migration 033", () => {
  it("leaves no seeded account usable on a new installation", async () => {
    const seeded = await query("SELECT status, password_hash FROM platform_users WHERE email LIKE '%@omniplatform.internal'");
    expect(seeded).toHaveLength(4);
    expect(seeded.every((row) => row.status === "suspended" && row.password_hash === "!")).toBe(true);
  });

  it("revokes the seeded password, keeps other accounts, and can run again", async () => {
    const seeded = newEmail();
    const deactivated = newEmail();
    const changed = newEmail();
    await addStaff(seeded, SEEDED_HASH);
    await addStaff(deactivated, SEEDED_HASH, "deactivated");
    await addStaff(changed, await bcrypt.hash("a-changed-password", 4));

    await runMigration();
    await runMigration();

    expect(await account(seeded)).toMatchObject({ status: "suspended", password_hash: "!" });
    expect(await account(deactivated)).toMatchObject({ status: "deactivated", password_hash: "!" });
    expect((await login(changed, "a-changed-password")).status).toBe(200);
    const audit = await query(
      "SELECT id FROM platform_audit_logs WHERE platform_user_email = $1 AND action = 'staff.seed_password_revoked'",
      [seeded]
    );
    expect(audit).toHaveLength(1);
  });

  it("does not bring the password back when the account is made active again", async () => {
    const email = newEmail();
    await addStaff(email, SEEDED_HASH);
    await runMigration();
    expect((await login(email, "!")).status).toBe(403);
    await query("UPDATE platform_users SET status = 'active' WHERE email = $1", [email]);
    expect((await login(email, "!")).status).toBe(401);
  });
});

describe("create:super-admin", () => {
  it("creates an account that can sign in, with a random password", async () => {
    const access = await grantSuperAdminAccess({ email: newEmail(), name: "First Admin" });
    expect(access.password).toHaveLength(24);
    const { status, body } = await login(access.email, access.password);
    expect(status).toBe(200);
    expect(body.user.role).toBe("super_admin");
    expect((await account(access.email))!.password_hash).not.toContain(access.password);
  });

  it("restores a suspended super admin with a new password", async () => {
    const email = newEmail();
    await addStaff(email, SEEDED_HASH);
    await runMigration();
    const access = await grantSuperAdminAccess({ email: email.toUpperCase(), reset: true });
    expect((await login(email, access.password)).status).toBe(200);
  });

  it("refuses an existing email without --reset, unknown emails, other roles and bad input", async () => {
    const { email, password } = await grantSuperAdminAccess({ email: newEmail(), name: "Kept" });
    await expect(grantSuperAdminAccess({ email, name: "Again" })).rejects.toThrow("already has a staff account");
    expect((await login(email, password)).status).toBe(200);

    await expect(grantSuperAdminAccess({ email: newEmail(), reset: true })).rejects.toThrow("No staff account");
    await expect(grantSuperAdminAccess({ email: "nope", name: "X" })).rejects.toThrow("valid email");
    await expect(grantSuperAdminAccess({ email: newEmail() })).rejects.toThrow("--name is required");

    await query("UPDATE platform_users SET role = 'support_agent' WHERE email = $1", [email]);
    await expect(grantSuperAdminAccess({ email, reset: true })).rejects.toThrow("not a super admin");
  });
});

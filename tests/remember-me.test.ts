import { randomUUID } from "crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { query } from "../src/db/pool";
import { createWorkspace, startApi, TestApi } from "./support/fixtures";

const PASSWORD = "a-good-password";
const HOUR = 60 * 60;
const email = `${randomUUID()}@example.test`;

let api: TestApi;
beforeAll(async () => {
  api = await startApi();
  const { tenantId } = await createWorkspace();
  await query("INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, $3, 'agent')", [
    tenantId,
    email,
    await bcrypt.hash(PASSWORD, 4),
  ]);
});
afterAll(() => api.close());

async function loginHours(extra: Record<string, unknown>): Promise<number> {
  const { status, body } = await api.request("POST", "/api/auth/login", { body: { email, password: PASSWORD, ...extra } });
  expect(status).toBe(200);
  expect((await api.request("GET", "/api/auth/me", { auth: `Bearer ${body.token}` })).status).toBe(200);
  const { iat, exp } = jwt.decode(body.token) as { iat: number; exp: number };
  return (exp - iat) / HOUR;
}

describe("Remember me", () => {
  it("keeps the normal lifetime when ticked, and for API clients that do not send it", async () => {
    expect(await loginHours({ rememberMe: true })).toBe(7 * 24);
    expect(await loginHours({})).toBe(7 * 24);
  });

  it("ends after 12 hours when not ticked", async () => {
    expect(await loginHours({ rememberMe: false })).toBe(12);
  });
});

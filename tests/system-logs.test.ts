import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryOne } from "../src/db/pool";
import { logger, memoryLogs } from "../src/utils/logger";
import { createPlatformStaff, createWorkspace, startApi, TestApi } from "./support/fixtures";

const ROUTES: Array<[string, string]> = [
  ["GET", "/api/system/status"],
  ["GET", "/api/system/logs"],
  ["GET", "/api/system/errors"],
  ["GET", "/api/system/logs/download?type=error"],
  ["POST", "/api/system/logs/clear"],
];

let api: TestApi;
beforeAll(async () => {
  api = await startApi();
});
afterAll(() => api.close());

describe("server logs, which cover every workspace", () => {
  it.each(ROUTES)("refuses workspace owners and other staff roles: %s %s", async (method, path) => {
    const { auth } = await createWorkspace();
    const support = await createPlatformStaff("support_agent");
    logger.error("kept");
    const kept = memoryLogs.size();

    expect((await api.request(method, path)).status).toBe(401);
    expect((await api.request(method, path, { auth })).status).toBe(401);
    // A login token in the address must not get in either.
    const separator = path.includes("?") ? "&" : "?";
    const withToken = `${path}${separator}token=${auth.replace("Bearer ", "")}`;
    expect((await api.request(method, withToken)).status).toBe(401);
    expect((await api.request(method, path, { auth: support.auth })).status).toBe(403);
    expect(memoryLogs.size()).toBeGreaterThanOrEqual(kept);
  });

  it("lets platform developers read them, and records who cleared them", async () => {
    const { id, auth } = await createPlatformStaff("platform_dev");
    const marker = `marker-${randomUUID()}`;
    logger.error(marker);

    const { status, body } = await api.request("GET", `/api/system/logs?search=${marker}`, { auth });
    expect(status).toBe(200);
    expect(body.logs).toHaveLength(1);

    expect((await api.request("POST", "/api/system/logs/clear", { auth })).status).toBe(200);
    expect(memoryLogs.getAll().some((entry) => entry.message === marker)).toBe(false);
    const audit = await queryOne(
      "SELECT id FROM platform_audit_logs WHERE platform_user_id = $1 AND action = 'telemetry.logs_cleared'",
      [id]
    );
    expect(audit).toBeTruthy();
  });
});

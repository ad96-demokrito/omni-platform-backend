import { Router } from "express";
import { asyncHandler } from "../../middleware/async-handler";
import { logPlatformAudit, requirePlatformAuth, PlatformAuthedRequest } from "../../middleware/platform-auth";
import { rateLimitByIp } from "../../middleware/rate-limit";
import { issueSocketTicket } from "../realtime/socket-tickets";
import {
  loginPlatformStaff,
  getPlatformStaffProfile,
  updatePlatformStaffProfile,
} from "./platform-auth.service";
import { disableMfa, enableMfa, startMfaSetup } from "./platform-mfa.service";

/** Records a change staff made to their own account. */
const auditOwnAccount = (req: PlatformAuthedRequest, action: string): Promise<void> =>
  logPlatformAudit({
    platformUser: req.platformUser!,
    action,
    targetType: "platform_user",
    targetId: req.platformUser!.id,
    req,
  });

export const platformAuthRouter = Router();

/**
 * POST /api/platform/auth/login
 * High-security staff login for internal platform staff. With two-step sign-in on, a login without `mfaToken` answers
 * 401 `MFA_REQUIRED` once the password is right.
 */
platformAuthRouter.post(
  "/login",
  rateLimitByIp("staff-login", 30, 15 * 60),
  asyncHandler(async (req, res) => {
    const { email, password, mfaToken } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const ipAddress = (req.headers["x-forwarded-for"] || req.socket.remoteAddress) as string;
    const userAgent = req.headers["user-agent"] as string;

    const result = await loginPlatformStaff({
      email: String(email).trim(),
      password: String(password),
      mfaToken,
      ipAddress,
      userAgent,
    });

    res.json(result);
  })
);

/**
 * GET /api/platform/auth/me
 * Authenticated session verification & profile retrieval for platform staff.
 */
platformAuthRouter.get(
  "/me",
  requirePlatformAuth,
  asyncHandler(async (req: PlatformAuthedRequest, res) => {
    const profile = await getPlatformStaffProfile(req.platformUser!.id);
    if (!profile) {
      return res.status(404).json({ error: "Platform staff profile not found" });
    }
    res.json({ user: profile });
  })
);

/**
 * PUT /api/platform/auth/profile
 * Allows platform staff to update their display name and credentials. After a password change the answer has a new
 * `token`, because every login issued before it has ended.
 */
platformAuthRouter.put(
  "/profile",
  requirePlatformAuth,
  asyncHandler(async (req: PlatformAuthedRequest, res) => {
    const { name, currentPassword, newPassword } = req.body;

    const updated = await updatePlatformStaffProfile({
      platformUserId: req.platformUser!.id,
      name,
      currentPassword,
      newPassword,
    });
    if (updated.token) await auditOwnAccount(req, "staff.password_changed");

    res.json(updated);
  })
);

/**
 * Two-step sign-in for the signed-in staff member. PUT, because finance logins may only use GET and PUT here.
 * 1. PUT /mfa/setup { currentPassword } -> { secret, otpauthUrl }   2. PUT /mfa/enable { mfaToken }
 */
platformAuthRouter.put(
  "/mfa/setup",
  requirePlatformAuth,
  asyncHandler(async (req: PlatformAuthedRequest, res) => {
    const setup = await startMfaSetup(req.platformUser!.id, req.body?.currentPassword);
    res.set("Cache-Control", "no-store").json(setup);
  })
);

platformAuthRouter.put(
  "/mfa/enable",
  requirePlatformAuth,
  asyncHandler(async (req: PlatformAuthedRequest, res) => {
    await enableMfa(req.platformUser!.id, req.body?.mfaToken);
    await auditOwnAccount(req, "staff.mfa_enabled");
    res.json({ mfaEnabled: true });
  })
);

/** PUT /api/platform/auth/mfa/disable { currentPassword, mfaToken } */
platformAuthRouter.put(
  "/mfa/disable",
  requirePlatformAuth,
  asyncHandler(async (req: PlatformAuthedRequest, res) => {
    await disableMfa(req.platformUser!.id, req.body?.currentPassword, req.body?.mfaToken);
    await auditOwnAccount(req, "staff.mfa_disabled");
    res.json({ mfaEnabled: false });
  })
);

/**
 * POST /api/platform/auth/socket-ticket
 * A ticket that opens one WebSocket for platform staff. Finance logins are refused by requirePlatformAuth.
 */
platformAuthRouter.post(
  "/socket-ticket",
  requirePlatformAuth,
  asyncHandler(async (req: PlatformAuthedRequest, res) => {
    const { id, role, email } = req.platformUser!;
    res.json(await issueSocketTicket({ kind: "platform", userId: id, role, email }));
  })
);

import http from "http";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";

import { logger } from "./utils/logger";
import { requestLogger } from "./middleware/request-logger";
import { errorHandler } from "./middleware/error-handler";

import { authRouter } from "./modules/auth/auth.routes";
import { channelsRouter } from "./modules/channels/channels.routes";
import { contactsRouter } from "./modules/contacts/contacts.routes";
import { contactFieldsRouter } from "./modules/contact-fields/contact-fields.routes";
import { conversationsRouter } from "./modules/conversations/conversations.routes";
import { webhooksRouter } from "./modules/webhooks/webhooks.routes";
import { metaCallbacksRouter } from "./modules/webhooks/meta-callbacks.routes";
import { outgoingWebhooksRouter } from "./modules/webhooks/outgoing-webhooks.routes";
import { flowsRouter } from "./modules/flows/flows.routes";
import { dealsRouter } from "./modules/deals/deals.routes";
import { campaignsRouter } from "./modules/campaigns/campaigns.routes";
import { linksRouter } from "./modules/links/links.routes";
import { sendCampaignBatch, sweepCampaigns } from "./modules/campaigns/campaign-worker";
import { processErasureQueue } from "./modules/erasure/erasure.service";
import {
  initDripSchedulerStatus,
  recordSweepError,
  recordSweepSuccess,
} from "./modules/campaigns/drip-scheduler-status";
import { whatsappOnboardingRouter } from "./modules/whatsapp-onboarding/embedded-signup.routes";
import { templateDraftsRouter } from "./modules/whatsapp-onboarding/template-drafts.routes";
import { templatesRouter } from "./modules/whatsapp-onboarding/templates.routes";
import { searchRouter } from "./modules/search/search.routes";
import { mediaRouter } from "./modules/media/media.routes";
import { systemRouter } from "./modules/system/system.routes";
import { productsRouter } from "./modules/commerce/products.routes";
import { ordersRouter } from "./modules/commerce/orders.routes";
import { paymentsRouter, paymentWebhooksRouter } from "./modules/commerce/payments.routes";
import { knowledgeBaseRouter } from "./modules/ai/knowledge-base.routes";
import { aiRouter } from "./modules/ai/ai.routes";
import { auditRouter } from "./modules/audit/audit.routes";
import { apiKeysRouter } from "./modules/api-keys/api-keys.routes";
import { teamRouter } from "./modules/team/team.routes";
import { teamsRouter } from "./modules/teams/teams.routes";
import { billingRouter } from "./modules/billing/billing.routes";
import { complianceRouter } from "./modules/compliance/compliance.routes";
import { analyticsRouter } from "./modules/analytics/analytics.routes";
import { platformAuthRouter } from "./modules/platform-auth/platform-auth.routes";
import { platformTenantsRouter } from "./modules/platform-governance/platform-tenants.routes";
import { platformTelemetryRouter } from "./modules/platform-governance/platform-telemetry.routes";
import { platformTestingRouter } from "./modules/platform-governance/platform-testing.routes";
import { platformStaffRouter } from "./modules/platform-governance/platform-staff.routes";
import { platformPlansRouter } from "./modules/platform-governance/platform-plans.routes";
import { platformSubscriptionsRouter, platformPaymentsRouter } from "./modules/platform-governance/platform-subscriptions.routes";
import { platformSupportRouter } from "./modules/platform-governance/platform-support.routes";
import { supportTicketRouter } from "./modules/support/support-ticket.routes";
import { webchatRouter, webchatTenantRouter } from "./modules/webchat/webchat.routes";
import { ensureMediaBucketExists } from "./db/object-storage";
import { ensureSearchIndices } from "./db/elasticsearch";
import { realtimeGateway } from "./modules/realtime/websocket.service";
import { getPendingMigrations, describeBuild } from "./db/migration-status";

import { resumeDelayedFlow } from "./modules/flows/flow-engine-runner";
import { initCampaignSendWorker, initFlowDelayWorker, initHandoffTimeoutWorker } from "./modules/jobs/queue.service";
import { resumeBotAfterHandoffTimeout } from "./modules/conversations/conversations.service";
import { OPTED_OUT_CODE, sendOutboundMessage } from "./modules/messages/messages.service";
import { assertBillingConfig } from "./modules/billing/config";
import { planLifecycleMode, processPlanLifecycle } from "./modules/billing/plan-lifecycle.service";
import { healthRouter } from "./modules/whatsapp-health/health.routes";
import { platformChannelHealthRouter } from "./modules/platform-governance/platform-channel-health.routes";
import {
  healthReconcileEnabled,
  healthReconcileIntervalMs,
  reconcileAllHealth,
} from "./modules/whatsapp-health/health-reconcile";
import { retryInvoiceEmails } from "./modules/billing/invoice-delivery.service";
import { retrySupersededCancellations } from "./modules/billing/subscription.service";

dotenv.config();

// A payment gateway without its webhook secret (or the app URL) must stop a production boot.
assertBillingConfig();

const app = express();

// Behind a reverse proxy (nginx, a load balancer) every request would otherwise appear to come from the proxy's own
// address, so per-IP rate limits (login, webchat, ...) would count all visitors together. TRUST_PROXY is the number of
// proxies in front of the app (1 for a single nginx); leave it unset when the app is reached directly.
const trustProxyHops = Number(process.env.TRUST_PROXY);
if (Number.isInteger(trustProxyHops) && trustProxyHops > 0) {
  app.set("trust proxy", trustProxyHops);
}

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    frameguard: false,
    contentSecurityPolicy: false,
  })
);
app.use(
  cors({
    origin: true,
    credentials: true,
  })
);
app.use(requestLogger);
/**
 * Capturing the raw bytes here (before parsing) is required for correct
 * webhook signature verification. Meta signs the literal request body it
 * sent, not a re-serialization of the parsed JSON — those two can differ in
 * whitespace, so re-serializing with JSON.stringify(req.body) and hashing
 * THAT (the original, buggier approach) only happens to work when the
 * sender's formatting coincidentally matches JSON.stringify's compact
 * output. See src/modules/webhooks/webhooks.routes.ts, which uses
 * req.rawBody instead.
 */
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  })
);

app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.use("/api/auth", authRouter);
app.use("/api/channels", healthRouter); // GET /api/channels/health, /api/channels/:id/health/events (before :id routes)
app.use("/api/channels", channelsRouter);
app.use("/api/channels", linksRouter); // adds GET /api/channels/:channelId/deep-link
app.use("/api/contacts", contactsRouter);
app.use("/api/contact-fields", contactFieldsRouter);
app.use("/api/template-drafts", templateDraftsRouter);
app.use("/api/conversations", conversationsRouter);
app.use("/api/flows", flowsRouter);
app.use("/api/deals", dealsRouter);
app.use("/api/campaigns", campaignsRouter);
app.use("/api/whatsapp-onboarding", whatsappOnboardingRouter);
app.use("/api/channels", templatesRouter); // adds GET/POST /api/channels/:channelId/templates
app.use("/api/search", searchRouter);
app.use("/api/media", mediaRouter);
app.use("/api/system", systemRouter);
app.use("/api/products", productsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/knowledge-bases", knowledgeBaseRouter);
app.use("/api/ai", aiRouter);
app.use("/api/audit-logs", auditRouter);
app.use("/api/api-keys", apiKeysRouter);
app.use("/api/team", teamRouter);
app.use("/api/teams", teamsRouter);
app.use("/api/billing", billingRouter);
app.use("/api/compliance", complianceRouter);
app.use("/api/analytics", analyticsRouter);

// Platform Governance & Super Admin Routers (Phase 9)
app.use("/api/platform/auth", platformAuthRouter);
app.use("/api/platform/tenants", platformTenantsRouter);
app.use("/api/platform/telemetry", platformTelemetryRouter);
app.use("/api/platform/testing", platformTestingRouter);
app.use("/api/platform/staff", platformStaffRouter);
app.use("/api/platform/plans", platformPlansRouter);
app.use("/api/platform/subscriptions", platformSubscriptionsRouter);
app.use("/api/platform/payments", platformPaymentsRouter);
app.use("/api/platform/support", platformSupportRouter);
app.use("/api/platform/channel-health", platformChannelHealthRouter);

// Tenant Helpdesk & Support Tickets
app.use("/api/support/tickets", supportTicketRouter);

// Live Webchat Widget (Public Visitor & Tenant Management)
app.use("/api/webchat", webchatRouter);
app.use("/api/channels/webchat", webchatTenantRouter);

app.use("/api/webhooks/subscriptions", outgoingWebhooksRouter);
app.use("/webhooks/payments", paymentWebhooksRouter);
app.use("/webhooks/meta", metaCallbacksRouter);
app.use("/webhooks", webhooksRouter);

// Global production-grade error handler
app.use(errorHandler);

process.on("unhandledRejection", (reason: any) => {
  logger.error(
    "Unhandled promise rejection (check for a raw Promise outside asyncHandler):",
    reason instanceof Error ? reason : new Error(String(reason))
  );
});

process.on("uncaughtException", (err: Error) => {
  logger.fatal("Uncaught Exception thrown in Node process:", err);
});

const server = http.createServer(app);

// Initialize Realtime WebSocket Gateway & Redis Pub/Sub
realtimeGateway.init(server).catch((err) => {
  logger.error("Failed to initialize realtime WebSocket gateway:", err);
});

const port = Number(process.env.PORT) || 4000;
server.listen(port, () => {
  logger.info(`omni-platform backend listening on :${port}`);
  logger.info(`build: ${describeBuild()}`);

  // Migrations are manual (`npm run migrate` / `migrate:prod`): shout if this build is running on an old schema
  getPendingMigrations()
    .then((pending) => {
      if (pending.length > 0) {
        logger.error(
          `DATABASE MIGRATIONS PENDING: ${pending.join(", ")}. This build expects them; run "npm run migrate:prod" ` +
            `(compiled) or "npm run migrate" and restart. Features that depend on them will fail until then.`
        );
      } else {
        logger.info("Database schema is up to date (no pending migrations)");
      }
    })
    .catch((err) => logger.error("Could not check pending migrations:", err));
});

/**
 * Bucket auto-creation only makes sense against a local/dev MinIO — see the
 * comment on ensureMediaBucketExists. Real AWS S3 usage should leave
 * MEDIA_S3_ENDPOINT unset and provision the bucket via infra tooling
 * instead. Either way, a storage outage at boot shouldn't crash the API —
 * media features degrade, the rest of the app still works.
 */
if (process.env.MEDIA_S3_ENDPOINT) {
  ensureMediaBucketExists().catch((err) =>
    console.error("[startup] failed to ensure media bucket exists (non-fatal):", err)
  );
}

/**
 * Same non-fatal-at-boot treatment for Elasticsearch — see
 * IMPLEMENTATION_TRACKER.md for why this hasn't been live-tested in every
 * environment. Search degrades gracefully if this fails; message/webhook
 * handling never depends on it.
 */
ensureSearchIndices().catch((err) =>
  console.error("[startup] failed to ensure Elasticsearch indices exist (non-fatal):", err)
);

/**
 * Campaigns (broadcast, flow and drip) are sent by a BullMQ worker, one small batch per channel at a time. The sweep
 * queues every channel that has messages due, so drip steps, retries and work lost in a restart all go out; a drip
 * step can be up to one interval late. DRIP_POLL_INTERVAL_MS sets the interval (default 30s).
 */
initCampaignSendWorker(sendCampaignBatch);

const CAMPAIGN_SWEEP_INTERVAL_MS = Number(process.env.DRIP_POLL_INTERVAL_MS) || 30_000;
const campaignSweepLog = logger.child({ module: "campaign-sweep" });
let campaignSweepRunning = false;
campaignSweepLog.info(`campaign sweep every ${CAMPAIGN_SWEEP_INTERVAL_MS}ms`);
initDripSchedulerStatus(CAMPAIGN_SWEEP_INTERVAL_MS);
setInterval(async () => {
  if (campaignSweepRunning) return;
  campaignSweepRunning = true;
  try {
    await sweepCampaigns();
    recordSweepSuccess();
  } catch (err) {
    recordSweepError(err);
    campaignSweepLog.error("campaign sweep failed", err);
  } finally {
    campaignSweepRunning = false;
  }
}, CAMPAIGN_SWEEP_INTERVAL_MS);

/**
 * Messages, files and search entries of deleted contacts and chats (plan/043). The queue is in Postgres, so several
 * processes can work on it and nothing is lost in a restart or an outage.
 */
const ERASURE_INTERVAL_MS = 30_000;
const erasureLog = logger.child({ module: "erasure" });
let erasureRunning = false;
setInterval(async () => {
  if (erasureRunning) return;
  erasureRunning = true;
  try {
    await processErasureQueue();
  } catch (err) {
    erasureLog.error("erasure pass failed", err);
  } finally {
    erasureRunning = false;
  }
}, ERASURE_INTERVAL_MS);

/**
 * Invoice emails that failed (or never finished) are tried again every hour, a few times each (plan/018).
 * Does nothing while INVOICE_EMAIL_ENABLED is off.
 */
const INVOICE_EMAIL_RETRY_INTERVAL_MS = 60 * 60 * 1000;
const invoiceRetryLog = logger.child({ module: "invoice-email-retry" });
let invoiceRetryRunning = false;
setInterval(async () => {
  if (invoiceRetryRunning) return;
  invoiceRetryRunning = true;
  try {
    await retryInvoiceEmails();
    await retrySupersededCancellations();
  } catch (err) {
    invoiceRetryLog.error("invoice email retry pass failed", err);
  } finally {
    invoiceRetryRunning = false;
  }
}, INVOICE_EMAIL_RETRY_INTERVAL_MS);

/**
 * Plan lifecycle: moves workspaces whose paid period (plus grace) ended to the Free plan and sends reminders for
 * prepaid plans that end soon. PLAN_LIFECYCLE_MODE=warn (the default) only logs what it would do, off disables it.
 */
const PLAN_LIFECYCLE_INTERVAL_MS = Number(process.env.PLAN_LIFECYCLE_INTERVAL_MS) || 60 * 60 * 1000;
const planLifecycleLog = logger.child({ module: "plan-lifecycle" });
if (planLifecycleMode() !== "off") {
  let lifecyclePassRunning = false;
  const runPlanLifecycle = async () => {
    if (lifecyclePassRunning) return;
    lifecyclePassRunning = true;
    try {
      const result = await processPlanLifecycle();
      if (result.downgraded || result.wouldDowngrade || result.remindersSent || result.wouldRemind) {
        planLifecycleLog.info(
          `mode=${result.mode} downgraded=${result.downgraded} wouldDowngrade=${result.wouldDowngrade} ` +
            `remindersSent=${result.remindersSent} wouldRemind=${result.wouldRemind}`
        );
      }
    } catch (err) {
      planLifecycleLog.error("plan lifecycle pass failed", err);
    } finally {
      lifecyclePassRunning = false;
    }
  };
  planLifecycleLog.info(`plan lifecycle mode=${planLifecycleMode()}, every ${PLAN_LIFECYCLE_INTERVAL_MS}ms`);
  setTimeout(runPlanLifecycle, 60_000); // first pass shortly after boot
  setInterval(runPlanLifecycle, PLAN_LIFECYCLE_INTERVAL_MS);
}

/**
 * WhatsApp number and template health (plan/024): webhooks keep it current; this pass is the safety net for events
 * Meta never delivered. WA_HEALTH_RECONCILE_MODE=off disables it. A Redis lock keeps several API instances from
 * running it at the same time.
 */
const healthReconcileLog = logger.child({ module: "whatsapp-health-reconcile" });
if (healthReconcileEnabled()) {
  let healthPassRunning = false;
  const runHealthReconcile = async () => {
    if (healthPassRunning) return;
    healthPassRunning = true;
    try {
      const result = await reconcileAllHealth();
      if (result) {
        healthReconcileLog.info(
          `channels=${result.channels} failedChannels=${result.failedChannels} wabas=${result.wabas} ` +
            `failedWabas=${result.failedWabas} changes=${result.changes}`
        );
      }
    } catch (err) {
      healthReconcileLog.error("health reconcile pass failed", err);
    } finally {
      healthPassRunning = false;
    }
  };
  healthReconcileLog.info(`health reconcile every ${healthReconcileIntervalMs()}ms`);
  setTimeout(runHealthReconcile, 2 * 60_000); // first pass shortly after boot, once the app is serving
  setInterval(runHealthReconcile, healthReconcileIntervalMs());
}

/**
 * Initialize BullMQ Flow Delay Worker for Wait nodes & automated retry loops
 */
initFlowDelayWorker(resumeDelayedFlow);

/**
 * Hand-off timeout: when nobody took a handed-off case in time, give it back to the bot and, if the
 * flow author wrote one, tell the customer. Errors are rethrown so BullMQ retries (bounded).
 */
initHandoffTimeoutWorker(async (jobData) => {
  const resumed = await resumeBotAfterHandoffTimeout(jobData.tenantId, jobData.conversationId, jobData.handoffAt);
  if (resumed && jobData.timeoutMessage) {
    await sendOutboundMessage({
      tenantId: jobData.tenantId,
      conversationId: jobData.conversationId,
      purpose: "automated",
      text: jobData.timeoutMessage,
    }).catch((err) => {
      // Expected when the customer opted out while waiting; anything else is retried.
      if ((err as { code?: string }).code !== OPTED_OUT_CODE) throw err;
    });
  }
});

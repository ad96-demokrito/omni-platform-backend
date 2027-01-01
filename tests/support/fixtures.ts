import { createHmac, randomInt, randomUUID } from "crypto";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import express from "express";
import jwt from "jsonwebtoken";
import { queryOne } from "../../src/db/pool";
import { errorHandler } from "../../src/middleware/error-handler";
import { authRouter } from "../../src/modules/auth/auth.routes";
import { sendCampaignBatch } from "../../src/modules/campaigns/campaign-worker";
import { analyticsRouter } from "../../src/modules/analytics/analytics.routes";
import { contactsRouter } from "../../src/modules/contacts/contacts.routes";
import { ordersRouter } from "../../src/modules/commerce/orders.routes";
import { paymentsRouter } from "../../src/modules/commerce/payments.routes";
import { productsRouter } from "../../src/modules/commerce/products.routes";
import { outgoingWebhooksRouter } from "../../src/modules/webhooks/outgoing-webhooks.routes";
import { aiRouter } from "../../src/modules/ai/ai.routes";
import { knowledgeBaseRouter } from "../../src/modules/ai/knowledge-base.routes";
import { complianceRouter } from "../../src/modules/compliance/compliance.routes";
import { campaignsRouter } from "../../src/modules/campaigns/campaigns.routes";
import { contactFieldsRouter } from "../../src/modules/contact-fields/contact-fields.routes";
import { conversationsRouter } from "../../src/modules/conversations/conversations.routes";
import { dealsRouter } from "../../src/modules/deals/deals.routes";
import { mediaRouter } from "../../src/modules/media/media.routes";
import { platformAuthRouter } from "../../src/modules/platform-auth/platform-auth.routes";
import { platformStaffRouter } from "../../src/modules/platform-governance/platform-staff.routes";
import { systemRouter } from "../../src/modules/system/system.routes";
import { webchatRouter, webchatTenantRouter } from "../../src/modules/webchat/webchat.routes";
import { webhooksRouter } from "../../src/modules/webhooks/webhooks.routes";
import { templateDraftsRouter } from "../../src/modules/whatsapp-onboarding/template-drafts.routes";
import { templatesRouter } from "../../src/modules/whatsapp-onboarding/templates.routes";
import type { FlowDefinition } from "../../src/modules/flows/flows.types";

async function insertId(sql: string, params: unknown[]): Promise<string> {
  const row = await queryOne<{ id: string }>(sql, params);
  if (!row) throw new Error("Fixture insert returned no row");
  return row.id;
}

export interface Workspace {
  tenantId: string;
  channelId: string;
  phoneNumberId: string;
  /** Authorization header value of the workspace owner. */
  auth: string;
}

export function tokenFor(tenantId: string, userId: string, role: string): string {
  return `Bearer ${jwt.sign({ tenantId, userId, role }, process.env.JWT_SECRET!, { expiresIn: "1h" })}`;
}

export async function createUser(tenantId: string, role: "owner" | "admin" | "agent" | "viewer"): Promise<string> {
  return insertId(
    `INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, 'not-a-hash', $3) RETURNING id`,
    [tenantId, `${role}-${randomUUID()}@example.test`, role]
  );
}

/** A member of the platform staff, with the Authorization header value of their login. */
export async function createPlatformStaff(role: string): Promise<{ id: string; auth: string }> {
  const email = `${randomUUID()}@example.test`;
  const id = await insertId(
    "INSERT INTO platform_users (email, password_hash, name, role) VALUES ($1, 'x', 'Staff', $2) RETURNING id",
    [email, role]
  );
  const claims = { platformUserId: id, email, name: "Staff", role, permissions: [], isPlatformUser: true };
  return { id, auth: `Bearer ${jwt.sign(claims, process.env.JWT_SECRET!, { expiresIn: "1h" })}` };
}

export async function createWorkspace(): Promise<Workspace> {
  const suffix = randomUUID();
  const phoneNumberId = `pn-${suffix}`;
  const tenantId = await insertId("INSERT INTO tenants (name) VALUES ($1) RETURNING id", [`Test ${suffix}`]);
  const userId = await createUser(tenantId, "owner");
  const channelId = await insertId(
    `INSERT INTO channels (tenant_id, type, display_name, credentials, status)
     VALUES ($1, 'whatsapp', 'Test number', $2, 'active') RETURNING id`,
    [tenantId, { phoneNumberId, accessToken: "test-token" }]
  );
  return { tenantId, channelId, phoneNumberId, auth: tokenFor(tenantId, userId, "owner") };
}

export interface TestContact {
  id: string;
  phone: string;
}

export async function createContact(
  workspace: Workspace,
  options: { optIn?: "opted_in" | "opted_out" | "unknown"; tags?: string[]; name?: string } = {}
): Promise<TestContact> {
  const phone = `9199${randomInt(1e9, 1e10)}`;
  const id = await insertId(
    `INSERT INTO contacts (tenant_id, channel_id, external_id, name, attributes, opt_in_status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      workspace.tenantId,
      workspace.channelId,
      phone,
      options.name ?? "Priya",
      { tags: options.tags ?? [] },
      options.optIn ?? "opted_in",
    ]
  );
  return { id, phone };
}

/** An open conversation whose customer wrote just now, so free text is allowed. */
export async function createConversation(workspace: Workspace, contact: TestContact): Promise<string> {
  return insertId(
    `INSERT INTO conversations (tenant_id, contact_id, channel_id, status, last_inbound_at, last_message_at)
     VALUES ($1, $2, $3, 'open', now(), now()) RETURNING id`,
    [workspace.tenantId, contact.id, workspace.channelId]
  );
}

export async function createPublishedFlow(workspace: Workspace, definition: FlowDefinition): Promise<string> {
  return insertId(
    `INSERT INTO flows (tenant_id, name, definition, status) VALUES ($1, 'Test flow', $2, 'published') RETURNING id`,
    [workspace.tenantId, definition]
  );
}

export async function setDefaultFlow(workspace: Workspace, flowId: string): Promise<void> {
  await queryOne("UPDATE channels SET default_flow_id = $1 WHERE id = $2", [flowId, workspace.channelId]);
}

/** Runs the campaign worker on the workspace's channel until it reports no more work due now. */
export async function runCampaignWorker(workspace: Workspace): Promise<void> {
  while (await sendCampaignBatch(workspace));
}

export interface TestApi {
  server: Server;
  request(
    method: string,
    path: string,
    options?: { auth?: string; body?: unknown; headers?: Record<string, string> }
  ): Promise<{ status: number; body: any }>;
  /** Delivers a signed Meta webhook carrying one inbound WhatsApp message. */
  inbound(workspace: Workspace, contact: TestContact, message: Record<string, unknown>): Promise<number>;
  close(): Promise<void>;
}

/**
 * Starts the server on a free port and returns its origin. `fetch` refuses some ports (6000, 6666, ...) with "bad port",
 * and the system sometimes hands one of those out, so such a port is given back and another one taken.
 */
export async function listen(server: Server): Promise<string> {
  for (;;) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await (await fetch(origin)).arrayBuffer();
      return origin;
    } catch (err) {
      if ((err as { cause?: Error }).cause?.message !== "bad port") throw err;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}

/** The real routers behind a real HTTP server, without the timers and workers index.ts starts. */
export async function startApi(): Promise<TestApi> {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use("/api/ai", aiRouter);
  app.use("/api/knowledge-bases", knowledgeBaseRouter);
  app.use("/api/campaigns", campaignsRouter);
  app.use("/api/compliance", complianceRouter);
  app.use("/api/contact-fields", contactFieldsRouter);
  app.use("/api/template-drafts", templateDraftsRouter);
  app.use("/api/conversations", conversationsRouter);
  app.use("/api/channels/webchat", webchatTenantRouter);
  app.use("/api/channels", templatesRouter);
  app.use("/api/auth", authRouter);
  app.use("/api/platform/auth", platformAuthRouter);
  app.use("/api/platform/staff", platformStaffRouter);
  app.use("/api/webchat", webchatRouter);
  app.use("/api/deals", dealsRouter);
  app.use("/api/media", mediaRouter);
  app.use("/api/analytics", analyticsRouter);
  app.use("/api/contacts", contactsRouter);
  app.use("/api/products", productsRouter);
  app.use("/api/orders", ordersRouter);
  app.use("/api/payments", paymentsRouter);
  app.use("/api/webhooks/subscriptions", outgoingWebhooksRouter);
  app.use("/api/system", systemRouter);
  app.use("/webhooks", webhooksRouter);
  app.use(errorHandler);

  const server = createServer(app);
  const baseUrl = await listen(server);

  const request: TestApi["request"] = async (method, path, { auth, body, headers } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: auth } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON (for example "Not Found"): keep the text.
    }
    return { status: response.status, body: parsed };
  };

  return {
    server,
    request,
    async inbound(workspace, contact, message) {
      const body = JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: workspace.phoneNumberId },
                  contacts: [{ profile: { name: "Priya" } }],
                  messages: [{ from: contact.phone, id: `wamid.in.${randomUUID()}`, ...message }],
                },
              },
            ],
          },
        ],
      });
      const signature = createHmac("sha256", process.env.META_APP_SECRET!).update(body).digest("hex");
      const { status } = await request("POST", `/webhooks/whatsapp/${workspace.channelId}`, {
        body,
        headers: { "x-hub-signature-256": `sha256=${signature}` },
      });
      return status;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

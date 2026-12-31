import { query } from "../../db/pool";
import { endFlowRunsForContact } from "../flows/flows.service";

export type OptInStatus = "opted_in" | "opted_out" | "unknown";
export type OptInSource = "inbound_message" | "keyword" | "agent" | "import";

const OPT_OUT_KEYWORDS = new Set([
  "stop",
  "stop all",
  "stop promotions", // label of Meta's ready-made opt-out button on marketing templates
  "unsubscribe",
  "opt out",
  "optout",
  "cancel subscription",
]);
const OPT_IN_KEYWORDS = new Set(["start", "unstop", "subscribe", "opt in", "optin", "resume"]);

/**
 * Recognises a customer's opt-out / opt-in keyword. Only a message that is exactly the keyword counts, so a
 * sentence such as "please stop sending that to my old number" is not treated as an unsubscribe.
 */
export function parseOptKeyword(text: string | null | undefined): "opt_out" | "opt_in" | null {
  if (!text) return null;
  const normalized = text.trim().toLowerCase().replace(/[.!\s]+$/g, "");
  if (OPT_OUT_KEYWORDS.has(normalized)) return "opt_out";
  if (OPT_IN_KEYWORDS.has(normalized)) return "opt_in";
  return null;
}

/**
 * Explicit consent change (keyword reply or agent action). Always overrides the previous state.
 * Opting out also ends the contact's running flows, so their waiting steps never go out.
 */
export async function setContactOptIn(
  tenantId: string,
  contactId: string,
  status: Exclude<OptInStatus, "unknown">,
  source: OptInSource
): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE contacts
        SET opt_in_status = $1, opt_in_source = $2, opt_in_changed_at = now()
      WHERE id = $3 AND tenant_id = $4
      RETURNING id`,
    [status, source, contactId, tenantId]
  );
  if (rows.length === 0) return false;
  if (status === "opted_out") await endFlowRunsForContact(tenantId, contactId);
  return true;
}

/**
 * Records consent for contacts the business says agreed to be messaged (CSV import / add-contact checkbox).
 * Never overrides an opt-out: a customer who asked to stop stays stopped until they, or an agent, say otherwise.
 */
export async function markContactsOptedIn(
  tenantId: string,
  contactIds: string[],
  source: OptInSource
): Promise<void> {
  if (contactIds.length === 0) return;
  await query(
    `UPDATE contacts
        SET opt_in_status = 'opted_in', opt_in_source = $3, opt_in_changed_at = now()
      WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND opt_in_status <> 'opted_out'`,
    [tenantId, contactIds, source]
  );
}

export async function isContactOptedOut(tenantId: string, contactId: string): Promise<boolean> {
  const rows = await query(
    "SELECT 1 FROM contacts WHERE id = $1 AND tenant_id = $2 AND opt_in_status = 'opted_out'",
    [contactId, tenantId]
  );
  return rows.length > 0;
}

/** A customer who writes to the business first has opened the conversation, so mark consent unless one exists. */
export async function markOptedInFromInboundMessage(tenantId: string, contactId: string): Promise<void> {
  await query(
    `UPDATE contacts
        SET opt_in_status = 'opted_in', opt_in_source = 'inbound_message', opt_in_changed_at = now()
      WHERE id = $1 AND tenant_id = $2 AND opt_in_status = 'unknown'`,
    [contactId, tenantId]
  );
}

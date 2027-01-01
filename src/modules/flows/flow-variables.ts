import { isDeepStrictEqual } from "util";
import { queryOne } from "../../db/pool";
import { contactVariables } from "../contacts/contact-variables";

type Variables = Record<string, unknown>;

export interface FlowContact {
  channelId: string;
  /** What the contact's own fields give right now: {{name}}, {{city}}, {{contact.city}}, ... */
  variables: Variables;
  /** Names of the contact's custom fields. */
  attributeKeys: string[];
}

/** The contact of a conversation as it is now. */
export async function loadFlowContact(tenantId: string, conversationId: string): Promise<FlowContact | null> {
  const row = await queryOne<{
    id: string;
    name: string | null;
    external_id: string | null;
    attributes: Variables | null;
    channel_id: string;
  }>(
    `SELECT ct.id, ct.name, ct.external_id, ct.attributes, c.channel_id
     FROM conversations c
     JOIN contacts ct ON ct.id = c.contact_id AND ct.tenant_id = c.tenant_id
     WHERE c.id = $1 AND c.tenant_id = $2`,
    [conversationId, tenantId]
  );
  if (!row) return null;
  const variables = contactVariables(row);
  return {
    channelId: row.channel_id,
    variables: { ...variables, contact: { id: row.id, ...(variables.contact as Variables) } },
    attributeKeys: Object.keys(row.attributes ?? {}),
  };
}

/**
 * The variables to store with a run: what the flow itself collected. Values that only repeat the contact's fields are
 * left out, so that a message sent after a wait reads the contact again.
 */
export function withoutContactValues(variables: Variables, contact: Variables, stored: Variables): Variables {
  return Object.fromEntries(
    Object.entries(variables).filter(([key, value]) => key in stored || !isDeepStrictEqual(value, contact[key]))
  );
}

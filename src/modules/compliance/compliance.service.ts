import { query, queryOne, withTransaction } from "../../db/pool";
import { deleteMediaFolder } from "../../db/object-storage";
import { getMongoDb } from "../../db/mongo";
import { AuditService } from "../audit/audit.service";
import { httpError } from "../../utils/http-error";
import { logger } from "../../utils/logger";
import { removeContactsFromIndex, removeConversationMessagesFromIndex } from "../search/search.service";

const log = logger.child({ module: "compliance-service" });

export interface ContactDataExportBundle {
  exportMetadata: {
    exportDate: string;
    tenantId: string;
    contactId: string;
    requestedBy: string | null;
    legalBasis: string;
  };
  contact: any;
  conversations: any[];
  messages: any[];
  deals: any[];
  orders: any[];
}

const STATUS_EVENT_BATCH = 1000;

/** Files that staff, customers and webchat visitors sent in these chats, also uploads that were never sent. */
async function deleteChatFiles(tenantId: string, conversationIds: string[]): Promise<number> {
  let deletedCount = 0;
  for (const conversationId of conversationIds) {
    deletedCount += await deleteMediaFolder(`${tenantId}/${conversationId}/`);
    deletedCount += await deleteMediaFolder(`webchat/${tenantId}/${conversationId}/`);
  }
  return deletedCount;
}

async function removeFromSearch(tenantId: string, contactId: string, conversationIds: string[]): Promise<void> {
  if (!process.env.ELASTICSEARCH_URL) return; // search is not set up here, so nothing was indexed
  await removeConversationMessagesFromIndex(tenantId, conversationIds);
  await removeContactsFromIndex([contactId]);
}

/** Messages and their delivery status records: a WhatsApp message id contains the phone number. */
async function deleteChatMessages(tenantId: string, conversationIds: string[]): Promise<number> {
  if (conversationIds.length === 0) return 0;
  const mongo = await getMongoDb();
  const ofTheseChats = { tenantId, conversationId: { $in: conversationIds } };
  const messages = await mongo.collection("messages").find(ofTheseChats).project<{ id: string }>({ _id: 0, id: 1 }).toArray();
  for (let start = 0; start < messages.length; start += STATUS_EVENT_BATCH) {
    const messageIds = messages.slice(start, start + STATUS_EVENT_BATCH).map((message) => message.id);
    await mongo.collection("message_status_events").deleteMany({ tenantId, messageId: { $in: messageIds } });
  }
  return (await mongo.collection("messages").deleteMany(ofTheseChats)).deletedCount;
}

export class ComplianceService {
  /**
   * GDPR Article 15: Right of Access by the Data Subject.
   * Compiles an immutable, portable JSON export containing all personal data,
   * message histories, channel interactions, deals, and orders.
   */
  public static async exportContactData(params: {
    tenantId: string;
    contactId: string;
    actorId?: string;
    actorEmail?: string;
    ipAddress?: string;
  }): Promise<ContactDataExportBundle> {
    // 1. Fetch Contact
    const contact = await queryOne(
      "SELECT id, tenant_id, channel_id, external_id, name, attributes, opt_in_status, opt_in_source, opt_in_changed_at, created_at FROM contacts WHERE id = $1 AND tenant_id = $2",
      [params.contactId, params.tenantId]
    );

    if (!contact) {
      throw httpError(404, "Contact not found in this workspace");
    }

    // 2. Fetch Conversations
    const conversations = await query(
      `SELECT c.id, c.channel_id, ch.type AS channel_type, c.status, c.last_message_at, c.created_at
         FROM conversations c
         JOIN channels ch ON ch.id = c.channel_id AND ch.tenant_id = c.tenant_id
        WHERE c.contact_id = $1 AND c.tenant_id = $2`,
      [params.contactId, params.tenantId]
    );

    const convIds = conversations.map((c) => c.id);

    // 3. Fetch Messages from MongoDB. A failure stops the export: an incomplete one must not look complete.
    let messages: any[] = [];
    if (convIds.length > 0) {
      const mongo = await getMongoDb();
      messages = await mongo
        .collection("messages")
        .find({
          tenantId: params.tenantId,
          conversationId: { $in: convIds },
        })
        .project({ _id: 0 })
        .sort({ sentAt: 1 })
        .toArray();
    }

    // 4. Fetch CRM Deals
    const deals = await query(
      "SELECT id, title, stage, value, created_at, updated_at FROM deals WHERE contact_id = $1 AND tenant_id = $2",
      [params.contactId, params.tenantId]
    );

    // 5. Fetch Commerce Orders
    const orders = await query(
      "SELECT id, order_number, status, total_amount, currency, items, shipping_address, payment_status, created_at FROM orders WHERE contact_id = $1 AND tenant_id = $2",
      [params.contactId, params.tenantId]
    );

    // Audit log
    await AuditService.record({
      tenantId: params.tenantId,
      userId: params.actorId,
      userEmail: params.actorEmail,
      action: "compliance.export",
      resourceType: "contact",
      resourceId: params.contactId,
      details: {
        messagesCount: messages.length,
        conversationsCount: conversations.length,
      },
      ipAddress: params.ipAddress,
    });

    log.info("Exported GDPR data bundle for contact", {
      tenantId: params.tenantId,
      contactId: params.contactId,
      messagesCount: messages.length,
    });

    return {
      exportMetadata: {
        exportDate: new Date().toISOString(),
        tenantId: params.tenantId,
        contactId: params.contactId,
        requestedBy: params.actorEmail || params.actorId || "admin",
        legalBasis: "GDPR Article 15 / CCPA Data Subject Access Request",
      },
      contact,
      conversations,
      messages,
      deals,
      orders,
    };
  }

  /**
   * GDPR Article 17: Right to Erasure ('Right to be Forgotten').
   * Cascades permanent deletion across Postgres, MongoDB, stored files and the search index.
   */
  public static async purgeContactData(params: {
    tenantId: string;
    contactId: string;
    actorId?: string;
    actorEmail?: string;
    ipAddress?: string;
  }): Promise<{
    message: string;
    deletedItemsCount: { conversations: number; messages: number; files: number };
  }> {
    const contact = await queryOne<{ id: string; name: string; external_id: string }>(
      "SELECT id, name, external_id FROM contacts WHERE id = $1 AND tenant_id = $2",
      [params.contactId, params.tenantId]
    );

    if (!contact) {
      throw httpError(404, "Contact not found in this workspace");
    }

    // 1. Get conversation IDs
    const conversations = await query<{ id: string }>(
      "SELECT id FROM conversations WHERE contact_id = $1 AND tenant_id = $2",
      [params.contactId, params.tenantId]
    );
    const convIds = conversations.map((c) => c.id);

    // 2. Everything outside Postgres goes first. If a part fails, the contact and its conversations are still there, so
    // the erasure can be repeated; without the conversations nobody could find the rest again.
    let deletedMessagesCount = 0;
    let deletedFilesCount = 0;
    try {
      deletedFilesCount = await deleteChatFiles(params.tenantId, convIds);
      await removeFromSearch(params.tenantId, params.contactId, convIds);
      deletedMessagesCount = await deleteChatMessages(params.tenantId, convIds);
    } catch (err) {
      log.error("GDPR erasure stopped; it can be repeated", { tenantId: params.tenantId, contactId: params.contactId }, err);
      throw httpError(
        503,
        "Not everything could be erased, so the contact was kept. Please try again in a few minutes.",
        { expose: true, code: "ERASURE_INCOMPLETE" }
      );
    }

    // 3. Postgres, all or nothing. AI logs and webhook logs hold the texts of these chats.
    await withTransaction(async (client) => {
      const byContact = [params.tenantId, contact.id];
      const byConversations = [params.tenantId, convIds];
      await client.query("DELETE FROM ai_logs WHERE tenant_id = $1 AND conversation_id = ANY($2::uuid[])", byConversations);
      await client.query(
        "DELETE FROM webhook_delivery_logs WHERE tenant_id = $1 AND payload->>'conversation_id' = ANY($2::text[])",
        byConversations
      );
      // Entries of earlier versions named the contact; the contact's id stays as proof of what was done.
      await client.query(
        `UPDATE audit_logs SET details = details - ARRAY['contactName', 'externalId', 'contactIdentifier']
          WHERE tenant_id = $1 AND resource_type = 'contact' AND resource_id = $2`,
        byContact
      );
      await client.query("DELETE FROM deals WHERE tenant_id = $1 AND contact_id = $2", byContact);
      await client.query("DELETE FROM orders WHERE tenant_id = $1 AND contact_id = $2", byContact);
      await client.query("DELETE FROM conversations WHERE tenant_id = $1 AND contact_id = $2", byContact);
      await client.query("DELETE FROM contacts WHERE tenant_id = $1 AND id = $2", byContact);
    });

    // Audit log
    await AuditService.record({
      tenantId: params.tenantId,
      userId: params.actorId,
      userEmail: params.actorEmail,
      action: "compliance.delete",
      resourceType: "contact",
      resourceId: params.contactId,
      details: {
        deletedConversations: convIds.length,
        deletedMessages: deletedMessagesCount,
        deletedFiles: deletedFilesCount,
      },
      ipAddress: params.ipAddress,
    });

    log.info("Executed GDPR Right-to-be-Forgotten erasure for contact", {
      tenantId: params.tenantId,
      contactId: params.contactId,
      deletedConversations: convIds.length,
      deletedMessages: deletedMessagesCount,
    });

    return {
      message: `Personal data for contact ${contact.external_id || contact.name} has been permanently erased.`,
      deletedItemsCount: {
        conversations: convIds.length,
        messages: deletedMessagesCount,
        files: deletedFilesCount,
      },
    };
  }
}

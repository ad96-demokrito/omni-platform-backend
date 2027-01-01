import { assertChannelActive, Channel, getChannelWithCredentials } from "../channels/channels.service";
import { ChannelSendError } from "../channels/send-error";
import { claimCampaign, startDripCampaign, Campaign } from "./campaigns.service";
import {
  ClaimedRecipient,
  OUTCOME_UNKNOWN_CODE,
  PARTIALLY_SENT_CODE,
  advanceDripRecipient,
  completeDripRecipient,
  markRecipientFailed,
  markRecipientSent,
  retryRecipientLater,
} from "./campaign-queue";
import {
  BroadcastDefinition,
  DripDefinition,
  FlowCampaignDefinition,
  TemplateMessage,
  normalizeDripSteps,
} from "./campaigns.types";
import { assertMessagesSendable, collectTemplates } from "./campaign-launch-check";
import { findOrCreateOpenConversation } from "../conversations/conversations.service";
import { isContactOptedOut } from "../contacts/opt-in";
import { OPTED_OUT_CODE, OPTED_OUT_MESSAGE, sendOutboundMessage } from "../messages/messages.service";
import { interpolate } from "../../utils/interpolate";
import { isUuid } from "../../utils/http-error";
import { logger } from "../../utils/logger";
import { runFlowForConversation, FlowRunSkipReason } from "../flows/flow-engine-runner";
import { getFlow } from "../flows/flows.service";
import type { FlowDefinition } from "../flows/flows.types";
import { mapCarouselCardTexts } from "../channels/carousel-send";
import { mapButtonValues } from "../channels/template-button-values";
import { syncRecipientWithMessageStatus } from "./campaign-delivery-sync";

const log = logger.child({ module: "campaign-sender" });

/** Retries after the first attempt, waiting 1, 2, 4, 8 and 16 minutes. */
const MAX_RETRIES = 5;
const FIRST_RETRY_DELAY_MS = 60_000;

const SKIP_REASON_LABELS: Record<FlowRunSkipReason, string> = {
  locked: "another flow pass was already running for this conversation",
  handed_off: "conversation is handed off to a human agent",
  no_flow: "no flow is configured",
  flow_unpublished: "flow is missing or not published",
  nothing_sent: "the flow produced no message to send",
  stale_timer: "the flow has already moved on",
  run_ended: "the contact's flow was stopped",
};

// ── Launching ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Checks that the campaign can send at all, once, before it starts, resumes or retries. Throws a message for the
 * person who pressed the button.
 */
export async function assertCampaignCanSend(
  tenantId: string,
  campaign: Campaign
): Promise<{ channel: Channel; flow: FlowDefinition | null }> {
  const channel = await getChannelWithCredentials(tenantId, campaign.channel_id);
  if (!channel) throw new Error("Channel not found");
  assertChannelActive(channel);

  const { flowId } = campaign.definition as Partial<FlowCampaignDefinition>;
  if (flowId && campaign.type !== "drip") {
    const flow = await getFlow(tenantId, flowId);
    if (!flow || flow.status !== "published") {
      throw new Error(`Flow ${flowId} is missing or not published. Please publish the flow before launching the campaign.`);
    }
    return { channel, flow: flow.definition };
  }
  return { channel, flow: null };
}

/**
 * The checks of a first launch: also that WhatsApp would accept the messages. Resume and retry skip this part, so
 * campaigns already running keep working as they were started.
 */
async function assertCanLaunch(tenantId: string, campaign: Campaign): Promise<void> {
  const { channel, flow } = await assertCampaignCanSend(tenantId, campaign);
  await assertMessagesSendable(campaign, channel, flow);
}

/**
 * Why a campaign just saved could not be sent as it is, or null. Best effort, to warn while the person is still
 * editing; the launch itself checks everything, including approval on Meta.
 */
export async function describeLaunchProblem(tenantId: string, campaign: Campaign): Promise<string | null> {
  if (campaign.channel_type !== "whatsapp") return null;
  const { flowId } = campaign.definition as Partial<FlowCampaignDefinition>;
  const flow = isUuid(flowId) && campaign.type !== "drip" ? await getFlow(tenantId, flowId) : null;
  if (flowId && flow?.status !== "published") return null; // the form already shows drafts as such
  const collected = collectTemplates(campaign, flow?.definition ?? null);
  return "problem" in collected ? collected.problem : null;
}

/**
 * Launches a draft broadcast or flow campaign: the worker sends it in the background. Returns null when the campaign
 * is not a draft (already sending or finished), which makes a double click harmless.
 */
export async function launchCampaign(tenantId: string, campaign: Campaign): Promise<{ queued: number } | null> {
  // First, so a campaign that cannot start stays a draft and can be sent once the problem is fixed.
  await assertCanLaunch(tenantId, campaign);
  if (!(await claimCampaign(tenantId, campaign.id))) return null;
  return { queued: campaign.total_recipients ?? 0 };
}

/**
 * Starts a draft drip campaign. Step 1 goes out after its own delay (immediately when 0); the worker sends the rest.
 * Returns null when the campaign was already started. Throws when the saved steps are invalid, so a broken campaign
 * never starts.
 */
export async function startDrip(tenantId: string, campaign: Campaign): Promise<{ scheduled: number } | null> {
  const normalized = normalizeDripSteps((campaign.definition as Partial<DripDefinition>).steps);
  if ("error" in normalized) throw new Error(normalized.error);
  await assertCanLaunch(tenantId, { ...campaign, definition: { steps: normalized.steps } });
  return startDripCampaign({ tenantId, campaignId: campaign.id, steps: normalized.steps });
}

// ── Sending one recipient (called by the worker) ────────────────────────────────────────────────────────────────

export interface RecipientResult {
  outcome: "sent" | "failed" | "retry" | "skipped";
  /** The provider is holding back the whole number: stop the batch and let the channel rest. */
  holdChannel: boolean;
}

interface SendTarget {
  tenantId: string;
  channelId: string;
  recipient: ClaimedRecipient;
}

/**
 * Why this recipient must not be messaged, or null. Consent is read now, not when the campaign was launched, because
 * STOP can arrive while a long campaign is running.
 */
async function sendBlock(
  tenantId: string,
  recipient: ClaimedRecipient
): Promise<{ reason: string; code?: string } | null> {
  if (!recipient.in_workspace) return { reason: "Not sent: contact does not belong to this workspace" };
  if (await isContactOptedOut(tenantId, recipient.contact_id)) {
    return { reason: OPTED_OUT_MESSAGE, code: OPTED_OUT_CODE };
  }
  return null;
}

/** Values a campaign text can use: {{name}}, {{phone}}, {{contact.city}}, ... */
function recipientVariables(recipient: ClaimedRecipient): Record<string, unknown> {
  const attributes = recipient.attributes ?? {};
  const name = recipient.name || "";
  const phone = recipient.external_id || "";
  const email = attributes.email || "";
  return {
    name,
    phone,
    email,
    ...attributes,
    contact: { name, external_id: phone, phone, email, tags: attributes.tags || [], attributes, ...attributes },
  };
}

async function sendFlow(target: SendTarget, conversationId: string, flowId: string): Promise<string | undefined> {
  const { tenantId, recipient } = target;
  const outcome = await runFlowForConversation({
    tenantId,
    conversationId,
    defaultFlowId: flowId,
    campaign: { campaignId: recipient.campaign_id, recipientId: recipient.id },
  });
  if (outcome.status === "sent") return outcome.providerMessageId;
  // The flow sent nothing. A busy conversation (the customer is writing right now) is worth another try.
  throw new ChannelSendError(`Not sent: ${SKIP_REASON_LABELS[outcome.reason] ?? outcome.reason}`, {
    outcome: outcome.reason === "locked" ? "retryable" : "refused",
  });
}

async function sendTemplate(
  target: SendTarget,
  conversationId: string,
  template: TemplateMessage
): Promise<string | undefined> {
  const variables = recipientVariables(target.recipient);
  const templateParams: Record<string, string> = {};
  for (const [key, value] of Object.entries(template.params ?? {})) {
    templateParams[key] = interpolate(value, variables);
  }
  const headerValue = template.mediaStorageKey
    ? template.headerValue
    : template.headerValue && interpolate(template.headerValue, variables);
  if (template.headerValue?.trim() && !headerValue?.trim()) {
    throw Object.assign(new Error("Not sent: the template header is empty for this contact"), {
      code: "MISSING_TEMPLATE_VALUE",
    });
  }

  const message = await sendOutboundMessage({
    tenantId: target.tenantId,
    conversationId,
    purpose: "automated",
    type: "template",
    templateName: template.name,
    templateLanguage: template.language || "en",
    templateParams,
    headerType: template.headerType,
    // An uploaded header is signed fresh from its storage key on every send (sendOutboundMessage);
    // the URL saved at upload time expires, so a campaign sent days later would carry a dead link.
    // Without a stored file, a pasted URL / {{variable}} is filled in per recipient.
    headerValue,
    mediaStorageKey: template.mediaStorageKey,
    filename: template.filename,
    buttonParams: mapButtonValues(template.buttonParams, (value) => interpolate(value, variables)),
    // Carousel cards: {{name}}-style tokens are filled per recipient.
    carouselCards: template.carouselCards
      ? mapCarouselCardTexts(template.carouselCards, (value) => interpolate(value, variables))
      : undefined,
  });
  return message.provider_message_id;
}

/**
 * Sends the recipient's current message. Everything goes through a conversation (never straight through the adapter),
 * so the message is stored: it then shows in the team inbox and picks up delivered/read receipts.
 */
async function sendCurrentMessage(target: SendTarget): Promise<string | undefined> {
  const { tenantId, channelId, recipient } = target;
  let text: string | undefined;
  let template: TemplateMessage | undefined;
  if (recipient.campaign_type === "drip") {
    const step = (recipient.definition as DripDefinition).steps[recipient.current_step];
    template = step.template;
    if (!template) {
      text = interpolate(step.text ?? "", recipientVariables(recipient));
      // Meta rejects an empty text.body; fail with a reason an operator can act on instead.
      if (!text.trim()) throw new Error(`Drip step ${recipient.current_step + 1} has no message text`);
    }
  }

  const conversation = await findOrCreateOpenConversation({ tenantId, contactId: recipient.contact_id, channelId });

  if (template) return sendTemplate(target, conversation.id, template);

  if (text === undefined) {
    const definition = recipient.definition as BroadcastDefinition;
    if (definition.flowId) return sendFlow(target, conversation.id, definition.flowId);
    if (definition.templateName) {
      return sendTemplate(target, conversation.id, {
        ...definition,
        name: definition.templateName,
        language: definition.templateLanguage,
        params: definition.templateParams,
      });
    }
    text = interpolate(definition.text || "", recipientVariables(recipient));
  }

  const message = await sendOutboundMessage({ tenantId, conversationId: conversation.id, purpose: "automated", text });
  return message.provider_message_id;
}

/** Records a failed send: another try when that is safe, otherwise failed with a code that says why. */
async function recordFailure(recipient: ClaimedRecipient, err: unknown): Promise<RecipientResult> {
  const message = err instanceof Error ? err.message : String(err);
  if (!(err instanceof ChannelSendError)) {
    // Raised by our own checks before the provider was called (opted out, 24-hour window, plan limit, ...).
    const code = (err as { code?: unknown } | null)?.code;
    await markRecipientFailed(recipient.id, message, typeof code === "string" ? code : undefined);
    return { outcome: "failed", holdChannel: false };
  }

  if (err.outcome === "retryable" && recipient.attempts <= MAX_RETRIES) {
    const delayMs = FIRST_RETRY_DELAY_MS * 2 ** (recipient.attempts - 1);
    await retryRecipientLater(recipient.id, new Date(Date.now() + delayMs), message, err.providerCode);
    return { outcome: "retry", holdChannel: err.affectsChannel };
  }

  const code =
    err.outcome === "unknown"
      ? OUTCOME_UNKNOWN_CODE
      : err.outcome === "partial"
        ? PARTIALLY_SENT_CODE
        : err.providerCode;
  await markRecipientFailed(recipient.id, message, code);
  return { outcome: "failed", holdChannel: err.affectsChannel };
}

/** Marks the message as sent, or for a drip, schedules the next step. */
async function recordSuccess(target: SendTarget, providerMessageId?: string): Promise<void> {
  const { tenantId, recipient } = target;
  if (recipient.campaign_type === "drip") {
    const nextStepIndex = recipient.current_step + 1;
    const nextStep = (recipient.definition as DripDefinition).steps[nextStepIndex];
    if (!nextStep) return completeDripRecipient(recipient.id);
    const nextSendAt = new Date(Date.now() + nextStep.delayHours * 60 * 60 * 1000);
    return advanceDripRecipient(recipient.id, nextStepIndex, nextSendAt);
  }

  await markRecipientSent(recipient.id, providerMessageId);
  if (!providerMessageId) return;
  // A delivery receipt can beat the write above (the webhook handler had no recipient to update yet), so pull in
  // whatever status the message has already received.
  await syncRecipientWithMessageStatus(tenantId, providerMessageId).catch((err) => {
    log.error(`could not sync early delivery status of recipient ${recipient.id}`, err);
  });
}

/**
 * Sends one claimed recipient its current message and records what happened.
 * An error while recording is thrown on purpose: the claim then stays 'processing' and ends as OUTCOME_UNKNOWN,
 * because a message that may have gone out must not be sent again.
 */
export async function processRecipient(target: SendTarget): Promise<RecipientResult> {
  const { tenantId, recipient } = target;

  if (
    recipient.campaign_type === "drip" &&
    !(recipient.definition as DripDefinition).steps[recipient.current_step]
  ) {
    await completeDripRecipient(recipient.id);
    return { outcome: "skipped", holdChannel: false };
  }
  const block = await sendBlock(tenantId, recipient);
  if (block) {
    await markRecipientFailed(recipient.id, block.reason, block.code);
    return { outcome: "failed", holdChannel: false };
  }

  let providerMessageId: string | undefined;
  try {
    providerMessageId = await sendCurrentMessage(target);
  } catch (err) {
    log.warn("campaign message not sent", {
      campaignId: recipient.campaign_id,
      recipientId: recipient.id,
      attempt: recipient.attempts,
      outcome: err instanceof ChannelSendError ? err.outcome : "refused",
    });
    return recordFailure(recipient, err);
  }
  await recordSuccess(target, providerMessageId);
  return { outcome: "sent", holdChannel: false };
}

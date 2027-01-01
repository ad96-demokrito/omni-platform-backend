import { randomUUID } from "crypto";
import { queryOne } from "../../db/pool";
import { withLock } from "../../db/redis";
import type { CarouselReply } from "../channels/carousel-reply";
import { ChannelSendError } from "../channels/send-error";
import { MessagePurpose, sendOutboundMessage } from "../messages/messages.service";
import {
  getActiveFlowRun,
  getLatestFlowRun,
  createFlowRun,
  attachFlowRunToCampaign,
  updateFlowRun,
  endFlowRun,
  isFlowRunActive,
  getFlow,
} from "./flows.service";
import {
  advanceFlow,
  resumeFlowOnDeliveryStatus,
  AdvanceResult,
  HandoffRequest,
  OutboundFlowMessage,
  ScheduledResume,
} from "./flow-engine";
import { fillTemplateSetups } from "./flow-template-setups";
import { loadFlowContact, withoutContactValues } from "./flow-variables";
import { DelayedFlowJobData, scheduleDelayedFlowResume, scheduleHandoffTimeout } from "../jobs/queue.service";
import { recordCampaignAnswers } from "../campaigns/campaign-answers";
import { handOffConversation, markConversationNeedsHuman } from "../conversations/conversations.service";

/** Run variable naming the only wait timer that may still continue the run. */
const RESUME_TOKEN_KEY = "_resume_token";
const MAX_HANDOFF_CONTEXT_KEYS = 30;
const MAX_HANDOFF_CONTEXT_VALUE_LENGTH = 200;
/** Defaults every conversation already has on its contact; not worth repeating on the hand-off card. */
const CONTACT_DEFAULT_KEYS = ["name", "phone", "email", "contact"];

/**
 * The answers the flow collected, for the agent's hand-off card. Internal keys (`_…`), the contact's
 * own details, and anything that is not a short scalar are left out.
 */
function collectHandoffContext(
  variables: Record<string, unknown>,
  contactKeys: Iterable<string>
): Record<string, string | number | boolean> {
  const skip = new Set<string>([...CONTACT_DEFAULT_KEYS, ...contactKeys]);
  const context: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(variables)) {
    if (Object.keys(context).length >= MAX_HANDOFF_CONTEXT_KEYS) break;
    if (key.startsWith("_") || skip.has(key)) continue;
    if (typeof value === "string" && value.trim()) {
      context[key] = value.slice(0, MAX_HANDOFF_CONTEXT_VALUE_LENGTH);
    } else if (typeof value === "number" || typeof value === "boolean") {
      context[key] = value;
    }
  }
  return context;
}

/** Bot -> human: pause the bot, route the case, alert agents, and arm the optional timeout. */
async function applyHandoff(params: {
  tenantId: string;
  conversationId: string;
  request?: HandoffRequest;
  variables: Record<string, unknown>;
  contactKeys: Iterable<string>;
  flowName?: string;
}): Promise<void> {
  const { tenantId, conversationId, request } = params;
  try {
    const outcome = await handOffConversation({
      tenantId,
      conversationId,
      teamId: request?.teamId,
      agentUserId: request?.agentUserId,
      assignMode: request?.assignMode ?? "default",
      reason: request?.reason,
      priority: request?.priority ?? "normal",
      context: collectHandoffContext(params.variables, params.contactKeys),
      flowName: params.flowName,
    });

    // A timer only makes sense for a case nobody owns; an assigned case is a person's to answer.
    if (outcome.applied && outcome.handoffAt && request && request.timeoutMinutes > 0 && !outcome.assignedAgentUserId) {
      await scheduleHandoffTimeout(
        {
          tenantId,
          conversationId,
          handoffAt: outcome.handoffAt.toISOString(),
          timeoutMessage: request.timeoutMessage,
        },
        request.timeoutMinutes * 60
      );
    }
  } catch (err) {
    console.error(`[flow-engine] could not hand off conversation ${conversationId}:`, err);
    // Fall back to the old behaviour so agents at least see the case as pending.
    await markConversationNeedsHuman(tenantId, conversationId).catch((e) => {
      console.error(`[flow-engine] could not mark conversation ${conversationId} as pending:`, e);
    });
  }
}

/** True while a human owns the conversation (`conversations.bot_paused`). Tenant-scoped. */
async function isBotPaused(tenantId: string, conversationId: string): Promise<boolean> {
  const row = await queryOne<{ bot_paused: boolean }>(
    "SELECT bot_paused FROM conversations WHERE id = $1 AND tenant_id = $2",
    [conversationId, tenantId]
  );
  return row?.bot_paused === true;
}

export type FlowRunSkipReason =
  | "locked"
  | "handed_off"
  | "no_flow"
  | "flow_unpublished"
  | "nothing_sent"
  | "stale_timer"
  | "run_ended";

/**
 * What a flow pass actually did. `sent` means at least one message was accepted
 * by the channel provider; `skipped` means nothing went out (and why).
 */
export type FlowRunOutcome =
  | { status: "sent"; providerMessageId?: string }
  | { status: "skipped"; reason: FlowRunSkipReason };

interface FlowSendResult {
  /** The first message of the pass is the one a campaign recipient is tracked by. */
  firstProviderMessageId?: string;
  lastProviderMessageId?: string;
  /** The run ended between two messages (the customer sent STOP), so the rest were not sent. */
  runEnded: boolean;
}

/** Sends a pass's messages in order. */
async function sendFlowMessages(params: {
  tenantId: string;
  conversationId: string;
  flowRunId: string;
  purpose: MessagePurpose;
  messages: OutboundFlowMessage[];
  /** Called after each message the provider accepted, so a caller knows of it even when a later one throws. */
  onSent?: () => void;
}): Promise<FlowSendResult> {
  const { tenantId, conversationId, flowRunId, purpose, messages, onSent } = params;
  const result: FlowSendResult = { runEnded: false };
  for (const msg of messages) {
    if (!(await isFlowRunActive(flowRunId))) return { ...result, runEnded: true };
    if (msg.problem) throw new ChannelSendError(msg.problem, { outcome: "refused" });
    const sent = await sendOutboundMessage(
      msg.type === "template"
        ? {
            tenantId,
            conversationId,
            purpose,
            type: "template",
            templateName: msg.templateName,
            templateLanguage: msg.templateLanguage,
            templateParams: msg.templateParams,
            headerType: msg.headerType,
            headerValue: msg.headerValue,
            mediaStorageKey: msg.mediaStorageKey,
            filename: msg.filename,
            buttonParams: msg.buttonParams,
            carouselCards: msg.carouselCards,
          }
        : { tenantId, conversationId, purpose, text: msg.text }
    );
    onSent?.();
    result.firstProviderMessageId ??= sent.provider_message_id;
    result.lastProviderMessageId = sent.provider_message_id;
  }
  return result;
}

/**
 * Saves where a pass stopped and arms its wait timer. The token is stored before the job is queued, so a timer that
 * fires at once finds it. Returns false when the run ended meanwhile; no timer is armed then.
 */
async function saveFlowProgress(params: {
  tenantId: string;
  conversationId: string;
  flowRunId: string;
  nextNodeId: string | null;
  variables: Record<string, unknown>;
  status: "running" | "completed" | "handed_off";
  scheduledResume?: ScheduledResume;
}): Promise<boolean> {
  const { tenantId, conversationId, flowRunId, nextNodeId, status, scheduledResume } = params;
  const { [RESUME_TOKEN_KEY]: _previousToken, ...variables } = params.variables;
  const resumeToken = scheduledResume ? randomUUID() : undefined;
  if (resumeToken) variables[RESUME_TOKEN_KEY] = resumeToken;

  if (!(await updateFlowRun(flowRunId, { currentNodeId: nextNodeId, variables, status }))) return false;

  if (scheduledResume) {
    await scheduleDelayedFlowResume(
      { tenantId, conversationId, flowRunId, targetNodeId: scheduledResume.targetNodeId, resumeToken },
      scheduledResume.delaySeconds
    );
  }
  return true;
}

/** Closes a run whose step failed, so it no longer blocks or captures the contact's next flow. Never throws. */
async function failFlowRun(flowRunId: string): Promise<void> {
  await endFlowRun(flowRunId, "failed").catch((err) => {
    console.error(`[flow-engine] could not mark run ${flowRunId} failed:`, err);
  });
}

/** Persisted status of a pass: "waiting" and "awaiting_delivery" are both a run still in progress. */
const persistedStatus = (
  status: "running" | "waiting" | "awaiting_delivery" | "completed" | "handed_off"
): "running" | "completed" | "handed_off" =>
  status === "awaiting_delivery" || status === "waiting" ? "running" : status;

/**
 * Worker for wait-node timers. A failed step is logged and its run is closed, never retried: some of its messages
 * may have gone out. Only a conversation that is busy right now throws, so the queue tries again shortly.
 */
export async function resumeDelayedFlow(job: DelayedFlowJobData): Promise<void> {
  let outcome: FlowRunOutcome;
  try {
    outcome = await runFlowForConversation({
      tenantId: job.tenantId,
      conversationId: job.conversationId,
      defaultFlowId: null,
      resume: { nodeId: job.targetNodeId, flowRunId: job.flowRunId, token: job.resumeToken },
    });
  } catch (err) {
    console.error(`[flow-delay-worker] Error resuming flow for conversation ${job.conversationId}:`, err);
    return;
  }
  if (outcome.status === "skipped" && outcome.reason === "locked") {
    throw new Error(`Conversation ${job.conversationId} is busy; the flow timer will be retried`);
  }
}

/**
 * Called from the webhook handler after an inbound message is persisted,
 * or from a delayed queue worker waking up.
 */
export async function runFlowForConversation(params: {
  tenantId: string;
  conversationId: string;
  defaultFlowId: string | null;
  incomingText?: string;
  /** Set by a wait timer: continue at this node, but only in the run (and at the wait) the timer belongs to. */
  resume?: { nodeId: string; flowRunId: string; token?: string };
  /** Set by the campaign sender so the run's answers can be exported per recipient. */
  campaign?: { campaignId: string; recipientId: string };
  /** Set when the customer tapped a quick-reply button on a carousel card. */
  carouselReply?: CarouselReply;
}): Promise<FlowRunOutcome> {
  const { tenantId, conversationId, defaultFlowId, incomingText, resume, campaign, carouselReply } = params;
  // A campaign or a timer starts the pass on our initiative; anything else answers the customer.
  const purpose: MessagePurpose = campaign || resume ? "automated" : "reply";
  let sentCount = 0;

  const pass = withLock<FlowRunOutcome>(`flow-lock:${conversationId}`, 10_000, async () => {
    // A person owns this case (hand-off, assignment, claim or reply): the bot stays out of it.
    if (await isBotPaused(tenantId, conversationId)) {
      console.log(`[flow-engine] conversation ${conversationId} is owned by a human — skipping flow`);
      return { status: "skipped", reason: "handed_off" };
    }

    let flowRun = await getActiveFlowRun(conversationId);

    if (resume && (flowRun?.id !== resume.flowRunId || flowRun.variables?.[RESUME_TOKEN_KEY] !== resume.token)) {
      return { status: "skipped", reason: "stale_timer" };
    }

    // A campaign's flow always wins over a leftover run of another flow on the same conversation.
    if (flowRun && campaign && defaultFlowId && flowRun.flow_id !== defaultFlowId) {
      await endFlowRun(flowRun.id, "completed");
      flowRun = null;
    }

    if (!flowRun) {
      // Check if conversation was handed off to a human agent
      const latestRun = await getLatestFlowRun(conversationId);
      if (latestRun && latestRun.status === "handed_off") {
        console.log(`[flow-engine] conversation ${conversationId} is handed off to agent — skipping flow trigger`);
        return { status: "skipped", reason: "handed_off" };
      }

      if (!defaultFlowId) return { status: "skipped", reason: "no_flow" }; // no flow configured for this channel
      flowRun = await createFlowRun({
        conversationId,
        flowId: defaultFlowId,
        campaignId: campaign?.campaignId,
        campaignRecipientId: campaign?.recipientId,
      });
    } else if (campaign && !flowRun.campaign_id && flowRun.flow_id === defaultFlowId) {
      // The contact is already in this flow: attribute the run to the campaign without restarting it.
      await attachFlowRunToCampaign(flowRun.id, campaign.campaignId, campaign.recipientId);
      flowRun = { ...flowRun, campaign_id: campaign.campaignId, campaign_recipient_id: campaign.recipientId };
    }

    const flow = await getFlow(tenantId, flowRun.flow_id);
    if (!flow || flow.status !== "published") {
      console.warn(`[flow-engine] flow ${flowRun.flow_id} is missing or not published — skipping`);
      return { status: "skipped", reason: "flow_unpublished" };
    }

    // Read at every pass, so messages after a wait use the contact's latest values. What the flow collected itself wins.
    const contact = await loadFlowContact(tenantId, conversationId);
    const contactValues = contact?.variables ?? {};
    const storedVariables = flowRun.variables ?? {};
    const mergedVariables = {
      ...contactValues,
      ...storedVariables,
      // Which card/button the customer just tapped: usable as {{lastCardIndex}} / {{lastCardButton}}
      // in messages and conditions.
      ...(carouselReply
        ? { lastCardIndex: carouselReply.cardNumber, lastCardButton: carouselReply.button }
        : {}),
    };

    let advance: AdvanceResult;
    let sent: FlowSendResult;
    try {
      advance = await advanceFlow(
        contact ? await fillTemplateSetups(tenantId, contact.channelId, flow.definition) : flow.definition,
        { currentNodeId: flowRun.current_node_id, variables: mergedVariables },
        incomingText,
        resume?.nodeId,
        { tenantId, conversationId }
      );

      // An agent may have taken the case while this pass was computing (AI/RAG nodes are slow):
      // drop the bot's messages instead of talking over them.
      if (advance.outboundMessages.length > 0 && (await isBotPaused(tenantId, conversationId))) {
        await updateFlowRun(flowRun.id, {
          currentNodeId: flowRun.current_node_id,
          variables: flowRun.variables ?? {},
          status: "handed_off",
        });
        return { status: "skipped", reason: "handed_off" };
      }

      // The customer wrote while the flow waits: the timer already armed for this wait still stands.
      if (
        !resume &&
        advance.status === "waiting" &&
        advance.outboundMessages.length === 0 &&
        advance.nextNodeId === flowRun.current_node_id &&
        flowRun.variables?.[RESUME_TOKEN_KEY]
      ) {
        return { status: "sent" }; // nothing new went out, but the flow is running as designed
      }

      sent = await sendFlowMessages({
        tenantId,
        conversationId,
        flowRunId: flowRun.id,
        purpose,
        messages: advance.outboundMessages,
        onSent: () => {
          sentCount++;
        },
      });
      const saved =
        !sent.runEnded &&
        (await saveFlowProgress({
          tenantId,
          conversationId,
          flowRunId: flowRun.id,
          nextNodeId: advance.nextNodeId,
          variables: {
            ...withoutContactValues(advance.variables, contactValues, storedVariables),
            ...(sent.lastProviderMessageId && { _last_wamid: sent.lastProviderMessageId }),
          },
          status: persistedStatus(advance.status),
          scheduledResume: advance.scheduledResume,
        }));
      if (!saved) {
        return sent.firstProviderMessageId
          ? { status: "sent", providerMessageId: sent.firstProviderMessageId }
          : { status: "skipped", reason: "run_ended" };
      }
    } catch (err) {
      // A step threw or a send was refused (24h window closed, opted out, unreachable header media). Don't leave
      // the run "running": a later campaign would resume this flow instead of starting its own.
      await failFlowRun(flowRun.id);
      throw err;
    }

    if (advance.status === "handed_off") {
      await applyHandoff({
        tenantId,
        conversationId,
        request: advance.handoff,
        variables: advance.variables,
        contactKeys: contact?.attributeKeys ?? [],
        flowName: flow.name,
      });
    }

    if (flowRun.campaign_id && flowRun.campaign_recipient_id && advance.answers?.length) {
      // Best effort: a failed export record must never break the live conversation.
      await recordCampaignAnswers({
        tenantId,
        campaignId: flowRun.campaign_id,
        campaignRecipientId: flowRun.campaign_recipient_id,
        flowRunId: flowRun.id,
        answers: advance.answers,
      }).catch((err) => {
        console.error(`[flow-engine] could not record campaign answers for run ${flowRun.id}:`, err);
      });
    }

    // A flow that starts with a wait/delay node sends nothing yet but is running as designed.
    if (!sent.firstProviderMessageId && !advance.scheduledResume) return { status: "skipped", reason: "nothing_sent" };
    return { status: "sent", providerMessageId: sent.firstProviderMessageId };
  });

  let result: FlowRunOutcome | "locked";
  try {
    result = await pass;
  } catch (err) {
    if (sentCount === 0) throw err;
    // Running this flow again would repeat the messages that did go out.
    const reason = err instanceof Error ? err.message : String(err);
    throw new ChannelSendError(`The flow stopped after ${sentCount} message(s) were sent: ${reason}`, {
      outcome: "partial",
      cause: err,
    });
  }

  if (result === "locked") {
    console.warn(`[flow-engine] conversation ${conversationId} is already being processed — skipped this pass`);
    return { status: "skipped", reason: "locked" };
  }
  return result;
}

/**
 * Called when a delivery receipt or failure status webhook arrives from WhatsApp.
 */
export async function handleDeliveryStatusCallback(params: {
  tenantId: string;
  conversationId: string;
  providerMessageId: string;
  status: "sent" | "delivered" | "read" | "failed";
  errorCode?: string;
  errorMessage?: string;
}): Promise<void> {
  const { tenantId, conversationId, status, errorCode, errorMessage } = params;

  if (status !== "delivered" && status !== "read" && status !== "failed") {
    return; // 'sent' status is an ack, does not advance delivery-wait nodes
  }

  const result = await withLock(`flow-lock:${conversationId}`, 10_000, async () => {
    const flowRun = await getActiveFlowRun(conversationId);
    if (!flowRun || !flowRun.current_node_id) return;

    const flow = await getFlow(tenantId, flowRun.flow_id);
    if (!flow || flow.status !== "published") return;

    const contact = await loadFlowContact(tenantId, conversationId);
    const contactValues = contact?.variables ?? {};
    const storedVariables = flowRun.variables ?? {};
    const normalizedStatus = status === "read" ? "delivered" : status;

    let advance: AdvanceResult;
    try {
      advance = await resumeFlowOnDeliveryStatus(
        contact ? await fillTemplateSetups(tenantId, contact.channelId, flow.definition) : flow.definition,
        { currentNodeId: flowRun.current_node_id, variables: { ...contactValues, ...storedVariables } },
        normalizedStatus,
        { code: errorCode, message: errorMessage }
      );

      // The receipt moved nothing: the run is not waiting for one at this node.
      const unchanged = advance.outboundMessages.length === 0 && advance.nextNodeId === flowRun.current_node_id;

      // The flow's own message failed and the node has no failure path: end the run, otherwise it
      // stays "running" and the next campaign to this contact resumes it instead of its own flow.
      if (unchanged && status === "failed" && flowRun.variables?._last_wamid === params.providerMessageId) {
        console.warn(`[flow-engine] message failed (${errorCode ?? "unknown"}) — ending flow run ${flowRun.id}`);
        await endFlowRun(flowRun.id, "failed");
        return;
      }
      // Leave the run as it is, so a wait timer already armed for it still matches.
      if (unchanged && !advance.scheduledResume) return;

      // Send any subsequent messages along the chosen path
      const sent = await sendFlowMessages({
        tenantId,
        conversationId,
        flowRunId: flowRun.id,
        purpose: "automated",
        messages: advance.outboundMessages,
      });
      const saved =
        !sent.runEnded &&
        (await saveFlowProgress({
          tenantId,
          conversationId,
          flowRunId: flowRun.id,
          nextNodeId: advance.nextNodeId,
          variables: withoutContactValues(advance.variables, contactValues, storedVariables),
          status: persistedStatus(advance.status),
          scheduledResume: advance.scheduledResume,
        }));
      if (!saved) return;
    } catch (err) {
      await failFlowRun(flowRun.id);
      throw err;
    }

    // A "delivered"/"failed" branch can end in a hand-off node too; it needs the same treatment.
    if (advance.status === "handed_off") {
      await applyHandoff({
        tenantId,
        conversationId,
        request: advance.handoff,
        variables: advance.variables,
        contactKeys: contact?.attributeKeys ?? [],
        flowName: flow.name,
      });
    }
  });

  if (result === "locked") {
    console.warn(`[flow-engine] conversation ${conversationId} is locked during status update`);
  }
}

import { getGraphApiBaseUrl } from "../../config/meta";
import { logger } from "../../utils/logger";
import type { Channel } from "../channels/channels.service";
import { findFirstMessages } from "../flows/flow-first-messages";
import { describeMissingSetup, nodesWithoutValues } from "../flows/flow-template-setups";
import type { FlowDefinition } from "../flows/flows.types";
import { findMissingValue } from "../whatsapp-onboarding/template-values";
import { listAllTemplates } from "../whatsapp-onboarding/templates.service";
import type { Campaign } from "./campaigns.service";
import type { BroadcastDefinition, DripDefinition, TemplateMessage } from "./campaigns.types";

const log = logger.child({ module: "campaign-launch-check" });

const DEFAULT_LANGUAGE = "en";

interface UsedTemplate {
  /** Where it is used, for the error message: "Step 2", "The flow", "This campaign". */
  label: string;
  message: TemplateMessage;
}

/**
 * The templates a WhatsApp campaign opens with, or why it cannot be sent. Looks only at the campaign itself, never at
 * Meta. `flow` holds the values of the templates it follows. Plain-text broadcasts have no template and stay allowed: they reach contacts who wrote in the last 24 hours.
 */
export function collectTemplates(
  campaign: Pick<Campaign, "type" | "definition">,
  flow: FlowDefinition | null
): { templates: UsedTemplate[] } | { problem: string } {
  if (campaign.type === "drip") {
    const { steps } = campaign.definition as DripDefinition;
    const textStep = steps.findIndex((step) => !step.template);
    if (textStep >= 0) {
      return {
        problem: `Step ${textStep + 1} is plain text. A WhatsApp drip needs an approved template in every step.`,
      };
    }
    return { templates: steps.map((step, i) => ({ label: `Step ${i + 1}`, message: step.template! })) };
  }

  if (flow) {
    const { templates, textNodes } = findFirstMessages(flow);
    if (textNodes.length > 0) {
      return {
        problem:
          "This flow can start with a plain text message. In a WhatsApp campaign the first message on every path must " +
          "be an approved template.",
      };
    }
    if (templates.length === 0) return { problem: "This flow never sends a message." };
    const [withoutValues] = nodesWithoutValues(flow);
    if (withoutValues) return { problem: describeMissingSetup(withoutValues) };
    return {
      templates: templates.map((node) => ({
        label: "The flow",
        message: { ...node, name: node.templateName, params: node.templateParams },
      })),
    };
  }

  const broadcast = campaign.definition as BroadcastDefinition;
  if (!broadcast.templateName) return { templates: [] };
  return {
    templates: [
      {
        label: "This campaign",
        message: {
          ...broadcast,
          name: broadcast.templateName,
          language: broadcast.templateLanguage,
          params: broadcast.templateParams,
        },
      },
    ],
  };
}

/**
 * Refuses to launch a WhatsApp campaign that could not be delivered. Template approval is looked up on Meta once here,
 * never per recipient. Throws a message for the person who pressed the button.
 */
export async function assertMessagesSendable(
  campaign: Campaign,
  channel: Channel,
  flow: FlowDefinition | null
): Promise<void> {
  if (channel.type !== "whatsapp") return;
  const collected = collectTemplates(campaign, flow);
  if ("problem" in collected) throw new Error(collected.problem);
  if (collected.templates.length === 0) return;

  const { wabaId, accessToken } = (channel.credentials ?? {}) as { wabaId?: string; accessToken?: string };
  if (!wabaId || !accessToken) {
    // Channels created by hand have no WhatsApp account id, so there is nothing to look the template up in.
    log.warn(`template approval not checked: channel ${channel.id} has no WhatsApp account id`);
    return;
  }

  let list: Awaited<ReturnType<typeof listAllTemplates>>;
  try {
    list = await listAllTemplates(wabaId, accessToken, getGraphApiBaseUrl());
  } catch (err) {
    log.warn(`could not list templates for channel ${channel.id}`, { error: (err as Error).message });
    throw new Error("Could not check the template with WhatsApp. Please try again in a moment.");
  }

  for (const { label, message } of collected.templates) {
    const language = message.language || DEFAULT_LANGUAGE;
    const title = `template "${message.name}" (${language})`;
    const template = list.templates.find((t) => t.name === message.name && t.language === language);
    if (!template) {
      if (!list.complete) continue; // more templates than we read: absence proves nothing
      throw new Error(`${label} uses the ${title}, which does not exist on this WhatsApp account.`);
    }
    if (template.status?.toUpperCase() !== "APPROVED") {
      const status = (template.status ?? "unknown").toLowerCase().replace(/_/g, " ");
      throw new Error(`${label} uses the ${title}, which is not approved (status: ${status}).`);
    }
    const missing = findMissingValue(message, template);
    if (missing) throw new Error(`${label} uses the ${title}, which ${missing}.`);
  }
}

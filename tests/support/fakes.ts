import { randomUUID } from "crypto";
import { vi } from "vitest";
import type { OutboundMessage } from "../../src/modules/channels/adapters/channel-adapter.interface";
import { WhatsAppAdapter } from "../../src/modules/channels/adapters/whatsapp.adapter";
import type { CampaignSendJobData, DelayedFlowJobData } from "../../src/modules/jobs/queue.service";

export interface DelayedJob {
  data: DelayedFlowJobData;
  delaySeconds: number;
}

/** Wait-node timers the app asked for; a test fires them by hand. */
export const delayedJobs: DelayedJob[] = [];

/** Channels the app asked the campaign worker to start on; a test runs the worker by hand. */
export const campaignJobs: CampaignSendJobData[] = [];

/** Every message that would have gone to Meta, in order. */
export const sentMessages: OutboundMessage[] = [];

type SendHook = (message: OutboundMessage) => void | Promise<void>;
let beforeSend: SendHook | null = null;

/** Runs as Meta "receives" each message: throw to refuse it, or change state to simulate a race. */
export function onSend(hook: SendHook): void {
  beforeSend = hook;
}

export const sentTo = (externalId: string): OutboundMessage[] =>
  sentMessages.filter((m) => m.toExternalContactId === externalId);

export function resetFakes(): void {
  delayedJobs.length = 0;
  campaignJobs.length = 0;
  sentMessages.length = 0;
  beforeSend = null;
  vi.spyOn(WhatsAppAdapter.prototype, "send").mockImplementation(async (message) => {
    await beforeSend?.(message);
    sentMessages.push(message);
    return { providerMessageId: `wamid.test.${randomUUID()}` };
  });
}

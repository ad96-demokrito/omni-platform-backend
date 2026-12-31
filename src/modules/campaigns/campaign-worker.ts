import { withRenewableLock } from "../../db/redis";
import { logger } from "../../utils/logger";
import { getChannelWithCredentials } from "../channels/channels.service";
import { CampaignSendJobData, enqueueCampaignSend } from "../jobs/queue.service";
import {
  claimNextRecipient,
  failStaleClaims,
  finalizeFinishedCampaigns,
  findChannelsWithDueWork,
  pauseCampaignsOnChannel,
} from "./campaign-queue";
import { processRecipient } from "./campaign-sender";
import { recordBatch } from "./drip-scheduler-status";

const log = logger.child({ module: "campaign-worker" });

/** Messages per turn. Small, so many channels share the worker slots fairly. */
const BATCH_SIZE = 20;
/** Pause between two messages of the same number. */
const SEND_GAP_MS = 250;
/** Renewed before every message; after a crash the channel is free again within this time. */
const CHANNEL_LOCK_TTL_MS = 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends one batch of the channel's due campaign messages, one at a time. Returns true when more are due now, so the
 * caller queues another batch. Recipients are claimed one by one just before sending: a pause or cancel takes effect
 * with the next message, and a crash leaves at most one message with an unknown outcome.
 */
export async function sendCampaignBatch({ tenantId, channelId }: CampaignSendJobData): Promise<boolean> {
  const hasMore = await withRenewableLock(`campaign-send:${channelId}`, CHANNEL_LOCK_TTL_MS, async (renew) => {
    const channel = await getChannelWithCredentials(tenantId, channelId);
    if (!channel) return false;
    if (channel.status !== "active") {
      const paused = await pauseCampaignsOnChannel(tenantId, channelId);
      if (paused > 0) log.warn(`paused ${paused} campaign(s): channel ${channelId} is ${channel.status}`);
      return false;
    }

    let processed = 0;
    let failed = 0;
    let channelHeld = false;
    for (let i = 0; i < BATCH_SIZE && !channelHeld; i++) {
      if (!(await renew())) return false; // another worker has taken over this channel
      const recipient = await claimNextRecipient(tenantId, channelId);
      if (!recipient) break;

      const result = await processRecipient({ tenantId, channelId, recipient });
      if (result.outcome === "sent") processed++;
      if (result.outcome === "failed") failed++;
      channelHeld = result.holdChannel;
      await sleep(SEND_GAP_MS);
    }
    if (processed + failed > 0) recordBatch({ processed, failed });

    await finalizeFinishedCampaigns(channelId);
    // A held channel rests until the next sweep.
    return !channelHeld && (await findChannelsWithDueWork(channelId)).length > 0;
  });
  return hasMore === "locked" ? false : hasMore;
}

/**
 * Safety net, run every 30 seconds: queues every channel with due messages (drip steps, retries, work lost by Redis
 * or a restart), closes claims of dead processes, and closes finished campaigns.
 */
export async function sweepCampaigns(): Promise<void> {
  const stale = await failStaleClaims();
  if (stale > 0) log.warn(`${stale} interrupted campaign message(s) marked as outcome unknown`);
  await finalizeFinishedCampaigns();
  for (const job of await findChannelsWithDueWork()) await enqueueCampaignSend(job);
}

/** Starts sending at once instead of at the next sweep. Best effort: without Redis the sweep picks the work up later. */
export function wakeCampaignWorker(job: CampaignSendJobData): void {
  enqueueCampaignSend(job).catch((err) => log.error(`could not wake the campaign worker for ${job.channelId}`, err));
}

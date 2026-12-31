import { Queue, Worker } from "bullmq";
import { logger } from "../../utils/logger";

export interface DelayedFlowJobData {
  tenantId: string;
  conversationId: string;
  flowRunId: string;
  targetNodeId: string;
  /** Matches the token stored on the run; a timer the run has moved past no longer matches. Absent on older jobs. */
  resumeToken?: string;
  retryAttempt?: number;
}

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

function parseRedisOptions(urlStr: string) {
  try {
    const url = new URL(urlStr);
    return {
      host: url.hostname || "localhost",
      port: Number(url.port) || 6379,
      password: url.password || undefined,
      username: url.username || undefined,
      maxRetriesPerRequest: null,
    };
  } catch {
    return { host: "localhost", port: 6379, maxRetriesPerRequest: null };
  }
}

const connection = parseRedisOptions(redisUrl);

export const flowDelayQueue = new Queue<DelayedFlowJobData>("flow-delayed-queue", {
  connection,
  defaultJobOptions: {
    // Only a busy conversation is retried (see resumeDelayedFlow); the lock lasts 10 seconds at most.
    attempts: 5,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

let flowWorker: Worker<DelayedFlowJobData> | null = null;

export async function scheduleDelayedFlowResume(
  jobData: DelayedFlowJobData,
  delaySeconds: number
): Promise<void> {
  const delayMs = Math.max(0, Math.floor(delaySeconds * 1000));
  await flowDelayQueue.add("resume-delayed-flow", jobData, {
    delay: delayMs,
  });
  console.log(
    `[job-queue] Scheduled flow resume for conversation ${jobData.conversationId} -> node ${jobData.targetNodeId} after ${delaySeconds}s`
  );
}

/** Armed when a hand-off node has a timeout; fires if nobody has taken the case by then. */
export interface HandoffTimeoutJobData {
  tenantId: string;
  conversationId: string;
  /** ISO time of the hand-off the timer belongs to; a newer hand-off makes the job a no-op. */
  handoffAt: string;
  timeoutMessage?: string;
}

export const handoffTimeoutQueue = new Queue<HandoffTimeoutJobData>("handoff-timeout-queue", {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  },
});

let handoffTimeoutWorker: Worker<HandoffTimeoutJobData> | null = null;

export async function scheduleHandoffTimeout(
  jobData: HandoffTimeoutJobData,
  delaySeconds: number
): Promise<void> {
  // The job id makes scheduling idempotent: the same hand-off never arms two timers.
  const jobId = `handoff-timeout-${jobData.conversationId}-${jobData.handoffAt.replace(/\D/g, "")}`;
  await handoffTimeoutQueue.add("handoff-timeout", jobData, {
    jobId,
    delay: Math.max(0, Math.floor(delaySeconds * 1000)),
  });
}

export function initHandoffTimeoutWorker(handler: (data: HandoffTimeoutJobData) => Promise<void>) {
  if (handoffTimeoutWorker) return handoffTimeoutWorker;

  handoffTimeoutWorker = new Worker<HandoffTimeoutJobData>(
    "handoff-timeout-queue",
    async (job) => {
      await handler(job.data);
    },
    { connection }
  );

  handoffTimeoutWorker.on("failed", (job, err) => {
    console.error(`[job-worker] Hand-off timeout failed for conversation ${job?.data.conversationId}:`, err);
  });

  return handoffTimeoutWorker;
}

export function initFlowDelayWorker(
  handler: (data: DelayedFlowJobData) => Promise<void>
) {
  if (flowWorker) return flowWorker;

  flowWorker = new Worker<DelayedFlowJobData>(
    "flow-delayed-queue",
    async (job: any) => {
      console.log(
        `[job-worker] Executing delayed flow resume for conversation ${job.data.conversationId} -> target node: ${job.data.targetNodeId}`
      );
      await handler(job.data);
    },
    { connection }
  );

  flowWorker.on("failed", (job: any, err: any) => {
    console.error(
      `[job-worker] Delayed flow job failed for conversation ${job?.data.conversationId}:`,
      err
    );
  });

  return flowWorker;
}

/** Sends the due campaign messages of one channel. Postgres holds the work; losing this job only delays it. */
export interface CampaignSendJobData {
  tenantId: string;
  channelId: string;
}

/** Channels that send at the same time. Each works through a small batch, then goes to the back of the queue. */
const CAMPAIGN_SEND_CONCURRENCY = 10;

const campaignSendQueue = new Queue<CampaignSendJobData>("campaign-send-queue", {
  connection,
  defaultJobOptions: {
    // Not retried here: the 30-second campaign sweep queues every channel that still has work.
    attempts: 1,
    // Finished jobs are removed at once, because a kept one would block the next job with the same id.
    removeOnComplete: true,
    removeOnFail: true,
  },
});

let campaignSendWorker: Worker<CampaignSendJobData, boolean> | null = null;

/** Queues a batch for the channel. Does nothing while one is already waiting or running. */
export async function enqueueCampaignSend(jobData: CampaignSendJobData): Promise<void> {
  await campaignSendQueue.add("campaign-send", jobData, { jobId: `campaign-send-${jobData.channelId}` });
}

/** `handler` sends one batch and returns true when the channel has more work due now. */
export function initCampaignSendWorker(handler: (data: CampaignSendJobData) => Promise<boolean>) {
  if (campaignSendWorker) return campaignSendWorker;
  const log = logger.child({ module: "campaign-send-worker" });

  campaignSendWorker = new Worker<CampaignSendJobData, boolean>(
    "campaign-send-queue",
    async (job) => handler(job.data),
    { connection, concurrency: CAMPAIGN_SEND_CONCURRENCY }
  );

  // Queued again from here, not from the handler: only now is the job id free.
  campaignSendWorker.on("completed", (job, hasMore) => {
    if (!hasMore) return;
    enqueueCampaignSend(job.data).catch((err) => log.error("could not queue the next campaign batch", err));
  });
  campaignSendWorker.on("failed", (job, err) => {
    log.error(`campaign batch failed for channel ${job?.data.channelId}`, err);
  });
  campaignSendWorker.on("error", (err) => log.error("campaign send worker error", err));

  return campaignSendWorker;
}

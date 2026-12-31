/**
 * In-memory heartbeat of the campaign sweep (see campaign-worker.ts and the setInterval in index.ts), so the campaign
 * page can show whether it is alive instead of leaving "pending" unexplained. It is per process
 * and resets on restart, which is fine for a single API instance; it holds timestamps, counts and
 * an error message only — never recipient data.
 */
export interface DripSchedulerStatus {
  intervalMs: number;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  /** Outcome of the last batch of messages, whichever workspace it belonged to. */
  lastProcessed: number;
  lastFailed: number;
}

const status: DripSchedulerStatus = {
  intervalMs: 0,
  lastRunAt: null,
  lastSuccessAt: null,
  lastError: null,
  lastProcessed: 0,
  lastFailed: 0,
};

export function initDripSchedulerStatus(intervalMs: number): void {
  status.intervalMs = intervalMs;
}

export function recordSweepSuccess(): void {
  const now = new Date().toISOString();
  status.lastRunAt = now;
  status.lastSuccessAt = now;
  status.lastError = null;
}

export function recordSweepError(err: unknown): void {
  status.lastRunAt = new Date().toISOString();
  status.lastError = err instanceof Error ? err.message : String(err);
}

export function recordBatch(result: { processed: number; failed: number }): void {
  status.lastProcessed = result.processed;
  status.lastFailed = result.failed;
}

export function getDripSchedulerStatus(): DripSchedulerStatus {
  return { ...status };
}

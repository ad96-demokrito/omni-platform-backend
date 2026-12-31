import { createClient } from "redis";
import { randomUUID } from "crypto";

export const redis = createClient({ url: process.env.REDIS_URL || "redis://localhost:6379" });

redis.on("error", (err) => console.error("Redis client error", err));

let connected = false;
export async function ensureRedisConnected() {
  if (!connected) {
    await redis.connect();
    connected = true;
  }
}

/**
 * Simple distributed lock (SET NX PX). Used so two near-simultaneous
 * webhook deliveries for the same conversation (Meta retries, or two
 * messages arriving a few ms apart) can't both advance the same flow_run
 * at once and corrupt its state. Not a full Redlock — fine for a single
 * Redis instance, revisit if Redis is ever sharded/clustered.
 */
export async function withLock<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>
): Promise<T | "locked"> {
  await ensureRedisConnected();
  const token = randomUUID();
  const acquired = await redis.set(key, token, { NX: true, PX: ttlMs });
  if (!acquired) return "locked";

  try {
    return await fn();
  } finally {
    // Only release if we still hold it (avoid deleting someone else's lock
    // if this one expired and was re-acquired mid-execution).
    const current = await redis.get(key);
    if (current === token) await redis.del(key);
  }
}

/**
 * Lock for work of unknown length: short-lived, so a crash frees it soon, and extended by calling `renew` between
 * steps. `renew` returns false once the lock belongs to someone else; the caller must then stop.
 */
export async function withRenewableLock<T>(
  key: string,
  ttlMs: number,
  fn: (renew: () => Promise<boolean>) => Promise<T>
): Promise<T | "locked"> {
  await ensureRedisConnected();
  const token = randomUUID();
  const acquired = await redis.set(key, token, { NX: true, PX: ttlMs });
  if (!acquired) return "locked";

  const renew = async (): Promise<boolean> => {
    if ((await redis.get(key)) === token) return Boolean(await redis.pExpire(key, ttlMs));
    // Expired during a slow step: take it back unless another worker has it.
    return (await redis.set(key, token, { NX: true, PX: ttlMs })) !== null;
  };

  try {
    return await fn(renew);
  } finally {
    if ((await redis.get(key)) === token) await redis.del(key);
  }
}

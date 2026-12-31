import { randomBytes } from "crypto";
import { ensureRedisConnected, redis } from "../../db/redis";
import { httpError } from "../../utils/http-error";

/**
 * A browser cannot send an Authorization header when it opens a WebSocket, and a login token in the URL ends up in
 * proxy logs and browser history. So the client first asks for a ticket over a normal authenticated request and puts
 * that in the URL: it works once, for a minute, and only opens a socket.
 */

/** Who a socket belongs to, as established by the route that issued the ticket. */
export type SocketIdentity =
  | { kind: "user"; tenantId: string; userId: string; role: string; email?: string }
  | { kind: "visitor"; tenantId: string; userId: string; conversationId: string }
  | { kind: "platform"; userId: string; role: string; email?: string };

export const SOCKET_TICKET_TTL_SECONDS = 60;
const TICKET_BYTES = 32;
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The Redis client queues commands while it is disconnected; a login request must not wait for that. */
const REDIS_TIMEOUT_MS = 3000;

const keyOf = (ticket: string): string => `ws:ticket:${ticket}`;

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Redis did not answer in time")), REDIS_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function issueSocketTicket(
  identity: SocketIdentity
): Promise<{ ticket: string; expiresInSeconds: number }> {
  const ticket = randomBytes(TICKET_BYTES).toString("base64url");
  const store = async (): Promise<void> => {
    await ensureRedisConnected();
    await redis.set(keyOf(ticket), JSON.stringify(identity), { EX: SOCKET_TICKET_TTL_SECONDS });
  };
  try {
    await withTimeout(store());
  } catch (err) {
    throw Object.assign(httpError(503, "Live updates are not available right now"), { cause: err });
  }
  return { ticket, expiresInSeconds: SOCKET_TICKET_TTL_SECONDS };
}

/** Returns who the ticket belongs to and uses it up, or null when it is unknown, expired or already used. */
export async function redeemSocketTicket(ticket: string): Promise<SocketIdentity | null> {
  if (!TICKET_PATTERN.test(ticket)) return null;
  const take = async (): Promise<string | null> => {
    await ensureRedisConnected();
    // One transaction, so two connections with the same ticket cannot both read it.
    const [stored] = await redis.multi().get(keyOf(ticket)).del(keyOf(ticket)).exec();
    return typeof stored === "string" ? stored : null;
  };
  const stored = await withTimeout(take());
  return stored ? (JSON.parse(stored) as SocketIdentity) : null;
}

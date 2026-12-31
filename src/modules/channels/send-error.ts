/**
 * What is known about a message whose send threw. Campaigns use it to decide whether trying again could send the
 * same message twice.
 *  - retryable: it was certainly not sent, and the same request may work later
 *  - refused:   it was certainly not sent, and trying again as it is will not help
 *  - unknown:   it may or may not have been sent (timeout, dropped connection, server error)
 *  - partial:   an earlier message of the same flow pass was sent, a later one was not
 */
export type SendFailureOutcome = "retryable" | "refused" | "unknown" | "partial";

export class ChannelSendError extends Error {
  readonly outcome: SendFailureOutcome;
  /** Provider error code, for example Meta's "131047". */
  readonly providerCode?: string;
  /** The whole number is held back, not just this recipient: other sends on the channel should wait too. */
  readonly affectsChannel: boolean;

  constructor(
    message: string,
    options: { outcome: SendFailureOutcome; providerCode?: string; affectsChannel?: boolean; cause?: unknown }
  ) {
    super(message);
    this.name = "ChannelSendError";
    this.outcome = options.outcome;
    this.providerCode = options.providerCode;
    this.affectsChannel = options.affectsChannel ?? false;
    if (options.cause !== undefined) Object.defineProperty(this, "cause", { value: options.cause });
  }
}

/** Failures that happen while the connection is being set up, before any byte of the request is sent. */
const NOT_CONNECTED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

interface NetworkCause {
  code?: string;
  syscall?: string;
  /** Set when Node tried several addresses of the host. */
  errors?: NetworkCause[];
}

function neverConnected(cause: NetworkCause | undefined): boolean {
  if (!cause) return false;
  if (cause.errors?.length) return cause.errors.every(neverConnected);
  return cause.syscall === "connect" || (cause.code !== undefined && NOT_CONNECTED_CODES.has(cause.code));
}

/** Turns an error thrown by `fetch` (or while reading its response) into a ChannelSendError. */
export function networkSendError(provider: string, err: unknown, timeoutSeconds: number): ChannelSendError {
  const error = err as { name?: string; message?: string; cause?: NetworkCause } | undefined;
  if (error?.name === "AbortError") {
    return new ChannelSendError(`${provider} API request timed out after ${timeoutSeconds} seconds.`, {
      outcome: "unknown",
      cause: err,
    });
  }
  const unreachable = neverConnected(error?.cause);
  return new ChannelSendError(`${provider} API network connection error: ${error?.message ?? String(err)}`, {
    outcome: unreachable ? "retryable" : "unknown",
    affectsChannel: unreachable,
    cause: err,
  });
}

const HTTP_TOO_MANY_REQUESTS = 429;

/** Outcome of an HTTP error answer that carries no more specific provider code. */
export function outcomeOfHttpStatus(status: number): "retryable" | "refused" | "unknown" {
  if (status === HTTP_TOO_MANY_REQUESTS) return "retryable";
  return status >= 500 ? "unknown" : "refused";
}

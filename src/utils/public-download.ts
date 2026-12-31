import dns from "dns";
import http from "http";
import https from "https";
import net from "net";
import { httpError } from "./http-error";

/**
 * Downloads a file from a URL a customer typed in. Our server sits inside a private network, so such a URL must never
 * reach an internal service (database, cloud metadata, localhost). The address is checked at the moment of connecting,
 * so neither a redirect nor a DNS name that changes its answer gets around it.
 */

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

const NOT_PUBLIC_IPV4 = new net.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this host
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 3], // multicast, reserved, broadcast
] as const) {
  NOT_PUBLIC_IPV4.addSubnet(network, prefix, "ipv4");
}

// Public IPv6 is 2000::/3; the exceptions inside it can wrap an IPv4 address or are not routed.
const GLOBAL_IPV6 = new net.BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");
const NOT_PUBLIC_IPV6 = new net.BlockList();
NOT_PUBLIC_IPV6.addSubnet("2001::", 23, "ipv6"); // protocol assignments, Teredo
NOT_PUBLIC_IPV6.addSubnet("2001:db8::", 32, "ipv6"); // documentation
NOT_PUBLIC_IPV6.addSubnet("2002::", 16, "ipv6"); // 6to4
NOT_PUBLIC_IPV6.addSubnet("3fff::", 20, "ipv6"); // documentation

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !NOT_PUBLIC_IPV4.check(address, "ipv4");
  if (family === 6) return GLOBAL_IPV6.check(address, "ipv6") && !NOT_PUBLIC_IPV6.check(address, "ipv6");
  return false;
}

export interface PublicDownloadOptions {
  maxBytes: number;
  timeoutMs?: number;
  /** Tests use this to allow a server on this machine. */
  isAllowedAddress?: (address: string) => boolean;
}

export interface DownloadedFile {
  bytes: Buffer;
  contentType: string;
  /** The address the file came from, after redirects. */
  url: URL;
}

/** One message for "blocked", "does not exist" and "no answer", so it cannot be used to map the internal network. */
function unreachable(cause?: unknown): Error {
  return Object.assign(httpError(400, "The media link could not be opened. Use a public link, or upload the file."), {
    cause,
  });
}

function parseLink(link: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(link, base);
  } catch (err) {
    throw unreachable(err);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) throw unreachable();
  return url;
}

function open(
  url: URL,
  isAllowed: (address: string) => boolean,
  signal: AbortSignal
): Promise<http.IncomingMessage> {
  // A literal address is connected to without a lookup, so it is checked here.
  const literal = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(literal) && !isAllowed(literal)) return Promise.reject(unreachable());

  const lookup: net.LookupFunction = (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 0);
      if (addresses.length === 0 || !addresses.every(({ address }) => isAllowed(address))) {
        return callback(new Error("Address is not public"), "", 0);
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };

  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    client
      .get(url, { lookup, signal, agent: false }, resolve)
      .on("error", (err) => reject(unreachable(err)));
  });
}

async function readLimited(response: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const tooLarge = () =>
    httpError(413, `The file behind the media link is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB.`);
  if (Number(response.headers["content-length"]) > maxBytes) {
    response.destroy();
    throw tooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) break; // leaving the loop closes the connection
      chunks.push(chunk);
    }
  } catch (err) {
    throw unreachable(err);
  }
  if (size > maxBytes) throw tooLarge();
  return Buffer.concat(chunks);
}

export async function downloadPublicFile(link: string, options: PublicDownloadOptions): Promise<DownloadedFile> {
  const isAllowed = options.isAllowedAddress ?? isPublicAddress;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let url = parseLink(link);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await open(url, isAllowed, signal);
    const status = response.statusCode ?? 0;
    if (REDIRECT_STATUSES.includes(status) && response.headers.location) {
      response.destroy();
      url = parseLink(response.headers.location, url);
      continue;
    }
    if (status !== 200) {
      response.destroy();
      throw unreachable();
    }
    return {
      bytes: await readLimited(response, options.maxBytes),
      contentType: (response.headers["content-type"] || "application/octet-stream").split(";")[0].trim(),
      url,
    };
  }
  throw unreachable();
}

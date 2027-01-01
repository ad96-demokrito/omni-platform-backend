import { getMediaObject } from "../../db/object-storage";
import { httpError } from "../../utils/http-error";
import { downloadPublicFile } from "../../utils/public-download";
import { isSafeMediaKey, tenantOwnsKey } from "../media/media.service";

/** Same limit as an uploaded file (media.routes.ts). */
const MAX_SAMPLE_BYTES = 100 * 1024 * 1024;
const SESSION_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 90_000;

/** File types Meta accepts as a header sample. */
const SAMPLE_TYPES: Record<string, { types: string[]; label: string }> = {
  IMAGE: { types: ["image/jpeg", "image/png"], label: "a JPG or PNG image" },
  VIDEO: { types: ["video/mp4"], label: "an MP4 video" },
  DOCUMENT: { types: ["application/pdf"], label: "a PDF document" },
};

/**
 * Meta only accepts a template header example as a handle from its Resumable Upload API —
 * a plain URL in `example.header_handle` is rejected with "Invalid parameter".
 */

async function readBody(body: any): Promise<Buffer> {
  if (body && typeof body.transformToByteArray === "function") {
    return Buffer.from(await body.transformToByteArray());
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** The object-storage key in one of our own `/api/media/file?key=…` links, if the header sample is such a link. */
export function storageKeyFromSource(source: unknown): string | undefined {
  if (typeof source !== "string" || !source.startsWith("/api/media/file")) return undefined;
  return new URL(source, "http://local").searchParams.get("key") || undefined;
}

function filenameOf(url: URL): string {
  const last = url.pathname.split("/").pop() || "header";
  try {
    return decodeURIComponent(last);
  } catch {
    return last; // a stray % in the link; the raw name is good enough
  }
}

/**
 * Loads the header file from object storage (by key), or by downloading a public URL. Both come from the customer, so
 * the key must be this tenant's own and the URL must not lead into our network.
 */
async function loadHeaderFile(
  tenantId: string,
  mediaStorageKey: string | undefined,
  source: string | undefined
): Promise<{ bytes: Buffer; contentType: string; filename: string }> {
  const key = mediaStorageKey || storageKeyFromSource(source);

  if (key) {
    if (!isSafeMediaKey(key) || !tenantOwnsKey(tenantId, key)) throw httpError(404, "Media file not found");
    const obj = await getMediaObject(key);
    return {
      bytes: await readBody(obj.body),
      contentType: obj.contentType,
      filename: key.split("/").pop() || "header",
    };
  }

  if (source && /^https?:\/\//i.test(source)) {
    const { bytes, contentType, url } = await downloadPublicFile(source, { maxBytes: MAX_SAMPLE_BYTES });
    return { bytes, contentType, filename: filenameOf(url) };
  }

  throw new Error("Header media file is missing — upload an image, video or document for the header");
}

export function isMetaUploadHandle(value: string | undefined): boolean {
  return !!value && !/^https?:\/\//i.test(value) && !value.startsWith("/");
}

const throwNoAnswer = (cause: unknown): never => {
  throw Object.assign(new Error("WhatsApp did not accept the sample file in time. Please try again."), { cause });
};

/** Uploads a header sample to Meta and returns the handle for `example.header_handle`. */
export async function uploadHeaderSample(params: {
  tenantId: string;
  accessToken: string;
  apiBaseUrl: string;
  format?: string;
  mediaStorageKey?: string;
  source?: string;
}): Promise<string> {
  const appId = process.env.META_APP_ID;
  if (!appId) throw new Error("META_APP_ID is not configured in backend/.env");

  const { bytes, contentType, filename } = await loadHeaderFile(
    params.tenantId,
    params.mediaStorageKey,
    params.source
  );
  const allowed = SAMPLE_TYPES[params.format ?? ""];
  if (allowed && !allowed.types.includes(contentType.split(";")[0].trim().toLowerCase())) {
    throw httpError(400, `The header sample must be ${allowed.label}.`);
  }

  const sessionUrl =
    `${params.apiBaseUrl}/${appId}/uploads` +
    `?file_name=${encodeURIComponent(filename)}&file_length=${bytes.length}&file_type=${encodeURIComponent(contentType)}`;
  const sessionRes = await fetch(sessionUrl, {
    method: "POST",
    headers: { Authorization: `Bearer ${params.accessToken}` },
    signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
  }).catch(throwNoAnswer);
  const session: any = await sessionRes.json().catch(() => ({}));
  if (!sessionRes.ok || !session.id) {
    throw new Error(`Meta upload session failed: ${session?.error?.message || sessionRes.status}`);
  }

  const uploadRes = await fetch(`${params.apiBaseUrl}/${session.id}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${params.accessToken}`, file_offset: "0" },
    body: bytes,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  }).catch(throwNoAnswer);
  const uploaded: any = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok || !uploaded.h) {
    throw new Error(`Meta file upload failed: ${uploaded?.error?.message || uploadRes.status}`);
  }
  return uploaded.h as string;
}

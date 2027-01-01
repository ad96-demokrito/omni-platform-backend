import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  HeadBucketCommand,
  CreateBucketCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const BUCKET = process.env.MEDIA_BUCKET || "omni-platform-media";

let client: S3Client | null = null;

/**
 * Works against real AWS S3, GCS's S3-interoperability mode, or a
 * self-hosted MinIO — the point of using the S3 API surface rather than a
 * provider-specific SDK (per architecture doc §3: "S3 or GCS", "cheap,
 * durable, scales independently"). forcePathStyle is needed for MinIO/most
 * self-hosted S3-compatible servers; real AWS ignores it harmlessly.
 */
export function getS3Client(): S3Client {
  if (!client) {
    client = new S3Client({
      region: process.env.MEDIA_S3_REGION || "us-east-1",
      endpoint: process.env.MEDIA_S3_ENDPOINT, // unset = real AWS; set = MinIO/self-hosted/local test double
      forcePathStyle: !!process.env.MEDIA_S3_ENDPOINT,
      credentials: process.env.MEDIA_S3_ACCESS_KEY
        ? {
            accessKeyId: process.env.MEDIA_S3_ACCESS_KEY,
            secretAccessKey: process.env.MEDIA_S3_SECRET_KEY || "",
          }
        : undefined, // falls back to the default AWS credential chain
    });
  }
  return client;
}

/**
 * Creates the bucket if it doesn't exist yet. Only meant for local/dev
 * against MinIO (see the MEDIA_S3_ENDPOINT check at the call site in
 * index.ts) — against real AWS S3, bucket provisioning is normally IaC's
 * job (Terraform, CloudFormation, etc.), not something the app does at
 * startup, and the app's IAM credentials often can't create buckets anyway.
 */
export async function ensureMediaBucketExists(): Promise<void> {
  const s3 = getS3Client();
  try {
    await s3.send(new HeadBucketCommand({ Bucket: BUCKET }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));
  }
}

export async function uploadMedia(params: {
  key: string;
  body: Buffer;
  contentType: string;
}): Promise<{ key: string; bucket: string }> {
  const s3 = getS3Client();
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: params.key,
      Body: params.body,
      ContentType: params.contentType,
    })
  );
  return { key: params.key, bucket: BUCKET };
}

/** A time-limited URL a client can use to fetch the media without needing storage credentials. */
export async function getMediaDownloadUrl(key: string, expiresInSeconds = 3600): Promise<string> {
  const s3 = getS3Client();
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key }), {
    expiresIn: expiresInSeconds,
  });
}

/** Meta downloads a template header right after the send request, so a day is plenty. */
const HEADER_MEDIA_URL_TTL_SECONDS = 24 * 60 * 60;

/**
 * URL to hand to WhatsApp for a template's media header. An uploaded file is always signed fresh
 * from its storage key: the URL saved on a flow node or campaign at upload time expires (7 days at
 * most), so reusing it would break every send after that. `savedValue` is the pasted external URL or
 * {{variable}} result, used when there is no storage key (or as a fallback if signing fails).
 */
export async function resolveHeaderMediaUrl(
  mediaStorageKey: string | undefined,
  savedValue: string | undefined
): Promise<string | undefined> {
  if (!mediaStorageKey) return savedValue;
  try {
    return await getMediaDownloadUrl(mediaStorageKey, HEADER_MEDIA_URL_TTL_SECONDS);
  } catch (err) {
    if (savedValue) return savedValue;
    throw err;
  }
}

export interface MediaObject {
  // The AWS SDK types Body as a union of Node/web streams; the route narrows it before piping.
  body: unknown;
  contentType: string;
  /** Bytes in `body` (the requested slice when `range` was passed). */
  contentLength?: number;
  /** `Content-Range` value, present only when `range` was passed and honoured. */
  contentRange?: string;
}

/** Fetch media object body and headers directly for streaming through API. `range` is an HTTP Range header value. */
export async function getMediaObject(key: string, range?: string): Promise<MediaObject> {
  const s3 = getS3Client();
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: range }));
  return {
    body: res.Body,
    contentType: res.ContentType || "application/octet-stream",
    contentLength: res.ContentLength,
    contentRange: res.ContentRange,
  };
}

// Invoices and credit notes (plan/018) are tax records that must be kept for years. They default to the media
// bucket under an `invoices/` prefix that no media route can read; set INVOICE_S3_BUCKET to keep them in a
// bucket with its own retention rules (the media bucket may have lifecycle rules that expire old files).
const INVOICE_BUCKET = process.env.INVOICE_S3_BUCKET || BUCKET;

export async function uploadInvoiceObject(params: { key: string; body: Buffer }): Promise<void> {
  await getS3Client().send(
    new PutObjectCommand({ Bucket: INVOICE_BUCKET, Key: params.key, Body: params.body, ContentType: "application/pdf" })
  );
}

export async function getInvoiceObject(key: string): Promise<Buffer> {
  const res = await getS3Client().send(new GetObjectCommand({ Bucket: INVOICE_BUCKET, Key: key }));
  const body = res.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
  if (!body?.transformToByteArray) throw new Error("Invoice object has no readable body");
  return Buffer.from(await body.transformToByteArray());
}

/** Removes an uploaded object, e.g. when the message it was uploaded for could not be sent. */
export async function deleteMedia(key: string): Promise<void> {
  const s3 = getS3Client();
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

const DELETE_CONCURRENCY = 10;

/**
 * Removes every object under a folder and returns how many there were. One request per object, because not every
 * S3-compatible store offers the bulk delete. Needs permission to list the bucket.
 */
export async function deleteMediaFolder(folder: string): Promise<number> {
  // "abc" would also match "abcd/...", and an empty prefix the whole bucket.
  if (!/^[^/].*[^/]\/$/.test(folder)) throw new Error("A media folder must be a path that ends with one slash");
  const s3 = getS3Client();
  let deletedCount = 0;
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: BUCKET, Prefix: folder, ContinuationToken: continuationToken })
    );
    const keys = (page.Contents ?? []).flatMap((object) => (object.Key ? [object.Key] : []));
    for (let start = 0; start < keys.length; start += DELETE_CONCURRENCY) {
      await Promise.all(keys.slice(start, start + DELETE_CONCURRENCY).map(deleteMedia));
    }
    deletedCount += keys.length;
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  return deletedCount;
}

/** Names of the folders directly inside a folder. */
export async function listMediaFolders(parent: string): Promise<string[]> {
  const s3 = getS3Client();
  const names: string[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: BUCKET, Prefix: parent, Delimiter: "/", ContinuationToken: continuationToken })
    );
    for (const { Prefix } of page.CommonPrefixes ?? []) if (Prefix) names.push(Prefix.slice(parent.length, -1));
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  return names;
}

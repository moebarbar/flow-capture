import type { Response } from "express";
import { randomUUID } from "crypto";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/**
 * S3-compatible object storage backend — used for Cloudflare R2 (and any other
 * S3-compatible service). Activated when the R2_* env vars are present. Exposes
 * the same surface objectStorage.ts delegates to, so the rest of the app is
 * unaware of the backend.
 *
 * Env:
 *   R2_ACCOUNT_ID        Cloudflare account id (used to derive the endpoint)
 *   R2_ACCESS_KEY_ID     S3 access key id (R2 API token id)
 *   R2_SECRET_ACCESS_KEY S3 secret (SHA-256 of the R2 API token value)
 *   R2_BUCKET            bucket name
 *   R2_ENDPOINT          optional explicit endpoint; defaults to the R2 host
 */

export function isS3Configured(): boolean {
  return !!(
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY &&
    process.env.R2_BUCKET &&
    (process.env.R2_ENDPOINT || process.env.R2_ACCOUNT_ID)
  );
}

function getBucket(): string {
  const b = process.env.R2_BUCKET;
  if (!b) throw new Error("R2_BUCKET is not set");
  return b;
}

function getEndpoint(): string {
  if (process.env.R2_ENDPOINT) return process.env.R2_ENDPOINT.replace(/\/+$/, "");
  return `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
}

let _client: S3Client | null = null;
function client(): S3Client {
  if (!_client) {
    _client = new S3Client({
      region: "auto", // required by the SDK; ignored by R2
      endpoint: getEndpoint(),
      forcePathStyle: true, // avoids DNS/subdomain issues with R2
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      },
    });
  }
  return _client;
}

/** `/objects/<key>` → `<key>`, tolerating historical double `/objects/` prefixes. */
export function keyFromObjectPath(objectPathOrKey: string): string {
  let key = objectPathOrKey.replace(/^\/+/, "");
  while (key.startsWith("objects/")) key = key.slice("objects/".length).replace(/^\/+/, "");
  return key;
}

// Only known-safe media is served inline; anything else is neutralized and
// forced to download — prevents stored-XSS from an uploaded text/html or SVG.
const INLINE_SAFE = new Set([
  "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp",
  "audio/mpeg", "audio/mp3", "audio/wav", "audio/ogg", "video/mp4", "video/webm",
]);
export function safeServeContentType(rawType: string | undefined): { contentType: string; inline: boolean } {
  const raw = (rawType || "application/octet-stream").toLowerCase();
  const inline = INLINE_SAFE.has(raw);
  return { contentType: inline ? raw : "application/octet-stream", inline };
}

export const s3Storage = {
  async createUploadTarget(
    contentType?: string
  ): Promise<{ uploadURL: string; objectPath: string }> {
    const key = `uploads/${randomUUID()}`;
    // Binding ContentType signs it into the presigned PUT: the client must send
    // the same Content-Type header, and R2 stores it as the object's real type
    // (served back by safeServeContentType — no more JPEG bytes labelled PNG).
    const uploadURL = await getSignedUrl(
      client(),
      new PutObjectCommand({
        Bucket: getBucket(),
        Key: key,
        ...(contentType ? { ContentType: contentType } : {}),
      }),
      { expiresIn: 900 }
    );
    return { uploadURL, objectPath: `/objects/${key}` };
  },

  async saveObject(
    key: string,
    data: Buffer,
    contentType: string,
    metadata?: Record<string, string>
  ): Promise<string> {
    await client().send(new PutObjectCommand({
      Bucket: getBucket(),
      Key: key,
      Body: data,
      ContentType: contentType,
      CacheControl: "public, max-age=31536000",
      Metadata: metadata,
    }));
    return `/objects/${key}`;
  },

  async readObjectBuffer(objectPathOrKey: string): Promise<Buffer> {
    const key = keyFromObjectPath(objectPathOrKey);
    const res = await client().send(new GetObjectCommand({ Bucket: getBucket(), Key: key }));
    const bytes = await (res.Body as any).transformToByteArray();
    return Buffer.from(bytes);
  },

  async deleteObject(key: string): Promise<boolean> {
    try {
      await client().send(new DeleteObjectCommand({ Bucket: getBucket(), Key: keyFromObjectPath(key) }));
      return true;
    } catch {
      return false;
    }
  },

  async getSignedReadUrl(key: string, ttlSec: number): Promise<string> {
    return getSignedUrl(
      client(),
      new GetObjectCommand({ Bucket: getBucket(), Key: keyFromObjectPath(key) }),
      { expiresIn: ttlSec }
    );
  },

  /** Stream an object to an Express response (server-proxied read). */
  async serveObject(objectPath: string, res: Response, cacheTtlSec = 86400, isPublic = true): Promise<void> {
    const key = keyFromObjectPath(objectPath);
    if (!key) {
      res.status(404).json({ error: "Object not found" });
      return;
    }
    try {
      const obj = await client().send(new GetObjectCommand({ Bucket: getBucket(), Key: key }));
      const { contentType, inline } = safeServeContentType(obj.ContentType);
      res.set({
        "Content-Type": contentType,
        ...(obj.ContentLength != null ? { "Content-Length": String(obj.ContentLength) } : {}),
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": inline ? "inline" : "attachment",
        // Session-authorized reads must not land in shared caches/CDNs
        "Cache-Control": `${isPublic ? "public" : "private"}, max-age=${cacheTtlSec}`,
      });
      const body = obj.Body as any;
      body.on?.("error", (err: Error) => {
        console.error("[R2] stream error:", err.message);
        if (!res.headersSent) res.status(500).json({ error: "Error streaming file" });
      });
      if (typeof body.pipe === "function") {
        body.pipe(res);
      } else {
        const bytes = await body.transformToByteArray();
        res.end(Buffer.from(bytes));
      }
    } catch (e: any) {
      const code = e?.$metadata?.httpStatusCode;
      if (code === 404 || e?.name === "NoSuchKey") {
        res.status(404).json({ error: "Object not found" });
      } else {
        console.error("[R2] serve error:", e?.message);
        if (!res.headersSent) res.status(500).json({ error: "Failed to serve object" });
      }
    }
  },
};

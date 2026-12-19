import crypto from "crypto";

/**
 * Signed, expiring access to /objects/ paths.
 *
 * GET /objects/* now requires either an authenticated session or a valid
 * HMAC signature in the query string. Public surfaces (share pages, embeds,
 * exports, KB articles, blog) mint signed URLs with a TTL so screenshots render
 * for anonymous viewers without making the whole bucket world-readable.
 *
 * Signature: HMAC-SHA256(SESSION_SECRET, "object:<key>:<exp>") where <key> is
 * the normalized object key (no "/objects/" prefix) and <exp> a unix timestamp.
 */

/** Default TTL for share/embed page image URLs. */
export const SHARE_IMAGE_TTL_SEC = 24 * 60 * 60; // 24h
/** Longer TTL for URLs baked into downloaded export files. */
export const EXPORT_IMAGE_TTL_SEC = 7 * 24 * 60 * 60; // 7d

/** Same normalization the serve route applies, so signatures always match. */
function normalizeKey(objectPathOrKey: string): string {
  let key = objectPathOrKey.split("?")[0].replace(/^\/+/, "");
  while (key.startsWith("objects/")) {
    key = key.slice("objects/".length).replace(/^\/+/, "");
  }
  return key;
}

function hmacFor(key: string, exp: number): string {
  const secret = process.env.SESSION_SECRET || "";
  return crypto
    .createHmac("sha256", secret)
    .update(`object:${key}:${exp}`)
    .digest("hex");
}

/**
 * Append exp+sig query params to a servable /objects/... path.
 * Non-object paths (absolute URLs, data URLs, null) pass through unchanged.
 */
export function signObjectPath(
  objectPath: string | null | undefined,
  ttlSec: number = SHARE_IMAGE_TTL_SEC
): string | null {
  if (!objectPath) return objectPath ?? null;
  if (!objectPath.startsWith("/objects/")) return objectPath;
  const key = normalizeKey(objectPath);
  if (!key) return objectPath;
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const base = objectPath.split("?")[0];
  return `${base}?exp=${exp}&sig=${hmacFor(key, exp)}`;
}

/** Verify the exp+sig query params for a /objects/... request path. */
export function verifySignedObjectPath(
  objectPath: string,
  exp: unknown,
  sig: unknown
): boolean {
  if (typeof exp !== "string" || typeof sig !== "string") return false;
  if (!/^\d{1,12}$/.test(exp) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const expNum = Number(exp);
  if (expNum < Math.floor(Date.now() / 1000)) return false;
  const key = normalizeKey(objectPath);
  if (!key) return false;
  const expected = Buffer.from(hmacFor(key, expNum), "hex");
  const given = Buffer.from(sig, "hex");
  return (
    expected.length === given.length && crypto.timingSafeEqual(expected, given)
  );
}

/**
 * Rewrite /objects/ image sources inside stored HTML (KB articles, blog posts)
 * to signed URLs at read time, so published content keeps rendering for
 * anonymous readers now that /objects/ reads are authenticated.
 */
export function signObjectUrlsInHtml(
  html: string | null | undefined,
  ttlSec: number = SHARE_IMAGE_TTL_SEC
): string {
  if (!html) return html ?? "";
  return html.replace(
    /(src=["'])(\/objects\/[^"'?\s]+)(["'])/g,
    (_m, pre, path, post) => `${pre}${signObjectPath(path, ttlSec)}${post}`
  );
}

import sharp from "sharp";
import { db } from "../db";
import { steps } from "@shared/schema";
import { sql, eq } from "drizzle-orm";
import {
  objectStorageService,
  isObjectStorageConfigured,
} from "../replit_integrations/object_storage";

/**
 * Derived image sizes (Product plan Phase 1).
 *
 * The extension uploads the full captureVisibleTab PNG at native device pixels
 * (a retina Mac gives ~2880px wide). That original stays lossless for zoom and
 * export; the app serves these derivatives:
 *   - display: 1600px-wide WebP q82 — editor and viewer
 *   - thumb:   320px-wide WebP q70 — step lists
 * Keys are stored in steps.metadata.images = { original, display, thumb,
 * width, height } via an ATOMIC jsonb merge (vision analysis writes metadata
 * concurrently; a read-modify-write would race).
 */

export interface StepImageVariants {
  original: string;
  display: string;
  thumb: string;
  width?: number;
  height?: number;
}

function derivedKeyBase(imageUrl: string): string {
  // "/objects/uploads/<uuid>" → "<uuid>" (sanitized)
  const key = imageUrl.slice("/objects/".length).replace(/^\/+/, "");
  const last = key.split("/").pop() || key;
  return last.replace(/[^a-zA-Z0-9_.-]/g, "").replace(/\.[a-z0-9]+$/i, "");
}

export async function generateStepDerivatives(
  stepId: number,
  imageUrl: string
): Promise<StepImageVariants | null> {
  if (!imageUrl || !imageUrl.startsWith("/objects/")) return null;
  if (!isObjectStorageConfigured()) return null;

  try {
    const buffer = await objectStorageService.readObjectBuffer(imageUrl);
    const meta = await sharp(buffer).metadata();

    const [displayBuf, thumbBuf] = await Promise.all([
      sharp(buffer)
        .resize({ width: 1600, withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer(),
      sharp(buffer)
        .resize({ width: 320, withoutEnlargement: true })
        .webp({ quality: 70 })
        .toBuffer(),
    ]);

    const base = derivedKeyBase(imageUrl);
    const [display, thumb] = await Promise.all([
      objectStorageService.saveObject(`derived/${base}-display.webp`, displayBuf, "image/webp"),
      objectStorageService.saveObject(`derived/${base}-thumb.webp`, thumbBuf, "image/webp"),
    ]);

    const images: StepImageVariants = {
      original: imageUrl,
      display,
      thumb,
      width: meta.width,
      height: meta.height,
    };

    // Atomic jsonb merge — never clobber geometry/vision fields written by
    // other background tasks.
    await db
      .update(steps)
      .set({
        metadata: sql`COALESCE(${steps.metadata}, '{}'::jsonb) || ${JSON.stringify({ images })}::jsonb`,
      })
      .where(eq(steps.id, stepId));

    console.log(
      `[Derivatives] Step ${stepId}: original ${meta.width}x${meta.height} → display ${displayBuf.length} B, thumb ${thumbBuf.length} B`
    );
    return images;
  } catch (err) {
    console.warn(`[Derivatives] Failed for step ${stepId}:`, (err as Error).message);
    return null;
  }
}

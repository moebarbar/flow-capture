/**
 * Pick the right stored image variant for a step (Product plan Phase 1).
 *
 * New captures store the full-resolution original plus server-derived sizes in
 * metadata.images = { original, display (1600w webp), thumb (320w webp) }.
 * Old steps have only imageUrl — every helper falls back to it, so pre-Phase-1
 * guides keep rendering unchanged.
 *
 * The editor intentionally shows the UNREDACTED image (redaction applies to
 * public share/embed/export surfaces, which the server maps separately).
 */

interface StepLike {
  imageUrl?: string | null;
  metadata?: unknown;
}

function images(step: StepLike): { original?: string; display?: string; thumb?: string } {
  return ((step?.metadata as any)?.images ?? {}) as any;
}

/** Editor / viewer main figure: 1600px WebP when available. */
export function stepDisplayUrl(step: StepLike | null | undefined): string | null {
  if (!step) return null;
  return images(step).display || step.imageUrl || null;
}

/** Step lists / timelines: 320px WebP when available. */
export function stepThumbUrl(step: StepLike | null | undefined): string | null {
  if (!step) return null;
  const v = images(step);
  return v.thumb || v.display || step.imageUrl || null;
}

/** Zoom / annotation / redaction tools: full-resolution original. */
export function stepOriginalUrl(step: StepLike | null | undefined): string | null {
  if (!step) return null;
  return images(step).original || step.imageUrl || null;
}

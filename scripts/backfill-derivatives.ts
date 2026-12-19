/**
 * One-off backfill: generate display/thumb WebP derivatives for existing steps
 * that have an /objects/ imageUrl but no metadata.images yet.
 *
 * Run (needs DATABASE_URL + the R2_*/GCS storage env vars):
 *   npm run derivatives:backfill
 *
 * Idempotent — steps that already have metadata.images are skipped, so it can
 * be re-run safely after a partial failure.
 */
import { db } from "../server/db";
import { steps } from "@shared/schema";
import { sql } from "drizzle-orm";
import { generateStepDerivatives } from "../server/services/derivativeService";
import { isObjectStorageConfigured } from "../server/replit_integrations/object_storage";

async function main() {
  if (!isObjectStorageConfigured()) {
    console.error("Object storage is not configured (R2_* or GCS_* env vars) — nothing to do.");
    process.exit(1);
  }

  const candidates = await db
    .select({ id: steps.id, imageUrl: steps.imageUrl })
    .from(steps)
    .where(
      sql`${steps.imageUrl} LIKE '/objects/%' AND (${steps.metadata} IS NULL OR ${steps.metadata}->'images' IS NULL)`
    );

  console.log(`Backfilling derivatives for ${candidates.length} step(s)...`);

  let ok = 0;
  let failed = 0;
  for (const s of candidates) {
    const result = await generateStepDerivatives(s.id, s.imageUrl!);
    if (result) {
      ok++;
      console.log(`  ✓ step ${s.id}`);
    } else {
      failed++;
      console.warn(`  ✗ step ${s.id} (see warning above)`);
    }
  }

  console.log(`Done: ${ok} generated, ${failed} failed, ${candidates.length - ok - failed} skipped.`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error("Backfill crashed:", e);
  process.exit(1);
});

import type { Express, Request } from "express";
import { isAuthenticated } from "../auth/replitAuth";
import {
  objectStorageService,
  isObjectStorageConfigured,
} from "./objectStorage";
import { verifySignedObjectPath } from "../../lib/signedObjects";

export interface ObjectStorageRouteOptions {
  /**
   * Given an authenticated user id and an /objects/... path, decide whether
   * the user may read the object (e.g. workspace membership on the owning
   * step's guide). When omitted, any authenticated user may read.
   */
  canReadObject?: (userId: string, objectPath: string) => Promise<boolean>;
}

function sessionUserId(req: Request): string | null {
  const r = req as any;
  if (typeof r.isAuthenticated === "function" && r.isAuthenticated()) {
    return r.user?.claims?.sub ?? null;
  }
  return null;
}

/**
 * Object storage routes.
 *
 * Upload flow:
 * 1. POST /api/uploads/request-url (authenticated) → presigned PUT URL + objectPath
 * 2. Client PUTs the file directly to the presigned URL
 * 3. Client stores objectPath (e.g. "/objects/uploads/<uuid>") in the DB
 *
 * Serving: GET /objects/* requires EITHER
 *   - a valid signed query token (?exp=...&sig=..., minted by signObjectPath for
 *     public share/embed/export surfaces), OR
 *   - an authenticated session whose user passes the canReadObject check.
 */
export function registerObjectStorageRoutes(
  app: Express,
  options: ObjectStorageRouteOptions = {}
): void {
  app.post("/api/uploads/request-url", isAuthenticated, async (req, res) => {
    try {
      if (!isObjectStorageConfigured()) {
        return res.status(503).json({
          error:
            "Object storage is not configured. Set the R2_* vars (or GCS_BUCKET and GCS_SERVICE_ACCOUNT_JSON).",
        });
      }

      const { name, size, contentType } = req.body;

      if (!name) {
        return res.status(400).json({
          error: "Missing required field: name",
        });
      }

      // Bind the real content type into the presigned PUT so the stored
      // object carries it (and is later served with it) — never a blanket
      // image/png default.
      const { uploadURL, objectPath } =
        await objectStorageService.createUploadTarget(
          typeof contentType === "string" && contentType ? contentType : undefined
        );

      res.json({
        uploadURL,
        objectPath,
        // Echo back the metadata for client convenience
        metadata: { name, size, contentType },
      });
    } catch (error) {
      console.error("Error generating upload URL:", error);
      res.status(500).json({ error: "Failed to generate upload URL" });
    }
  });

  app.get("/objects/:objectPath(*)", async (req, res) => {
    if (!isObjectStorageConfigured()) {
      return res.status(404).json({ error: "Object not found" });
    }

    // 1. Signed URL (public share/embed/export surfaces)
    const signedOk = verifySignedObjectPath(
      req.path,
      req.query.exp,
      req.query.sig
    );

    if (!signedOk) {
      // 2. Authenticated session + ownership check
      const userId = sessionUserId(req);
      if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      if (options.canReadObject) {
        let allowed = false;
        try {
          allowed = await options.canReadObject(userId, req.path);
        } catch (e) {
          console.error("[storage] canReadObject check failed:", e);
        }
        if (!allowed) {
          return res.status(403).json({ error: "Access denied" });
        }
      }
    }

    // serveObject handles both R2 (S3) and GCS, and writes its own error status.
    // Signed requests may be publicly cached; session-authorized ones must not.
    await objectStorageService.serveObject(req.path, res, 86400, signedOk);
  });
}

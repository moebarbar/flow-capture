import { anthropic } from "../lib/anthropic";
import { models } from "../config";
import { db } from "../db";
import { steps, guides } from "@shared/schema";
import { eq, asc, sql } from "drizzle-orm";
import { safeFetch } from "../lib/ssrf";
import {
  objectStorageService,
  isObjectStorageConfigured,
} from "../replit_integrations/object_storage";

interface StepContext {
  actionType: string;
  selector?: string | null;
  url?: string | null;
  elementText?: string | null;
  elementTag?: string | null;
  elementRole?: string | null;
  ariaLabel?: string | null;
  placeholder?: string | null;
  inputValue?: string | null;
  pageTitle?: string | null;
  associatedLabel?: string | null;
  nearestHeading?: string | null;
  pageSection?: string | null;
  formContext?: string | null;
  isDragDrop?: boolean;
  isFileUpload?: boolean;
  isPaste?: boolean;
  isRightClick?: boolean;
  isFormSubmit?: boolean;
  domChange?: { type: string; label: string } | null;
  fileNames?: string | null;
  pastedTextPreview?: string | null;
  rect?: { top: number; left: number; width: number; height: number } | null;
  viewport?: { width: number; height: number } | null;
}

/** "top right", "left side", "center of the page" — from capture geometry. */
function positionInWords(
  rect?: StepContext["rect"],
  viewport?: StepContext["viewport"]
): string | null {
  if (!rect || !viewport || !viewport.width || !viewport.height) return null;
  const cx = (rect.left + rect.width / 2) / viewport.width;
  const cy = (rect.top + rect.height / 2) / viewport.height;
  const h = cx < 1 / 3 ? "left" : cx > 2 / 3 ? "right" : "center";
  const v = cy < 1 / 3 ? "top" : cy > 2 / 3 ? "bottom" : "middle";
  if (h === "center" && v === "middle") return "center of the page";
  if (h === "center") return `${v} center`;
  if (v === "middle") return `${h} side`;
  return `${v} ${h}`;
}

interface VisionAnalysis {
  title: string;
  description: string;
  appName: string | null;
  intent: string;
  isSignificant: boolean;
  stepType: string;
}

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Detect the real image type from magic bytes — never trust the label. */
export function sniffMediaType(buf: Buffer): ImageMediaType {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) return "image/webp";
  return "image/png";
}

interface FetchedImage {
  base64: string;
  mediaType: ImageMediaType;
}

/**
 * Load a step image for vision analysis.
 * - /objects/ paths read STRAIGHT from object storage (R2/GCS) — never a round
 *   trip through APP_URL, so a bad env var can't break AI for every step.
 * - data: URLs (storage-unconfigured fallback) are decoded in place.
 * - Absolute http(s) URLs (rare) are SSRF-validated.
 */
async function fetchImageAsBase64(imageUrl: string, appBaseUrl: string): Promise<FetchedImage | null> {
  try {
    if (imageUrl.startsWith("data:")) {
      const comma = imageUrl.indexOf(",");
      if (comma === -1) return null;
      const meta = imageUrl.slice(5, comma); // e.g. "image/png;base64"
      const data = imageUrl.slice(comma + 1);
      const base64 = meta.includes("base64")
        ? data
        : Buffer.from(decodeURIComponent(data)).toString("base64");
      const buf = Buffer.from(base64, "base64");
      return { base64: buf.toString("base64"), mediaType: sniffMediaType(buf) };
    }

    if (!imageUrl.startsWith("http")) {
      // Our own stored object — read directly from the bucket when configured.
      if (isObjectStorageConfigured()) {
        const buf = await objectStorageService.readObjectBuffer(imageUrl);
        return { base64: buf.toString("base64"), mediaType: sniffMediaType(buf) };
      }
      // Last-resort fallback: fetch through our own base URL.
      const response = await fetch(`${appBaseUrl}${imageUrl}`);
      if (!response.ok) return null;
      const buf = Buffer.from(await response.arrayBuffer());
      return { base64: buf.toString("base64"), mediaType: sniffMediaType(buf) };
    }

    const response = await safeFetch(imageUrl);
    if (!response.ok) return null;
    const buf = Buffer.from(await response.arrayBuffer());
    return { base64: buf.toString("base64"), mediaType: sniffMediaType(buf) };
  } catch (err) {
    console.warn(`[VisionService] Image fetch failed for ${imageUrl.slice(0, 80)}:`, (err as Error).message);
    return null;
  }
}

/**
 * Analyze a step screenshot with Claude Vision.
 * Passes previous step titles for workflow chain context.
 * Runs asynchronously after step creation — does NOT block the response.
 */
export async function analyzeStepWithVision(
  stepId: number,
  imageUrl: string,
  context: StepContext,
  appBaseUrl: string,
  previousStepTitles?: string[]
): Promise<void> {
  try {
    const image = await fetchImageAsBase64(imageUrl, appBaseUrl);
    if (!image) {
      console.warn(`[VisionService] Could not fetch image for step ${stepId}`);
      return;
    }

    // Build rich context string for Claude
    const contextLines: string[] = [];
    if (context.url) contextLines.push(`Page URL: ${context.url}`);
    if (context.pageTitle) contextLines.push(`Page title: ${context.pageTitle}`);
    if (context.actionType) contextLines.push(`Action type: ${context.actionType}`);
    if (context.elementText) contextLines.push(`Element text: "${context.elementText}"`);
    if (context.associatedLabel) contextLines.push(`Field label: "${context.associatedLabel}"`);
    if (context.ariaLabel) contextLines.push(`Aria label: "${context.ariaLabel}"`);
    if (context.placeholder) contextLines.push(`Placeholder: "${context.placeholder}"`);
    if (context.elementTag) contextLines.push(`Element tag: ${context.elementTag}`);
    if (context.elementRole) contextLines.push(`Element role: ${context.elementRole}`);
    if (context.inputValue) contextLines.push(`Input value: "${context.inputValue}"`);
    if (context.nearestHeading) contextLines.push(`Nearest heading: "${context.nearestHeading}"`);
    if (context.pageSection) contextLines.push(`Page section: ${context.pageSection}`);
    if (context.formContext) contextLines.push(`Form: "${context.formContext}"`);
    if (context.selector) contextLines.push(`Selector: ${context.selector}`);
    const position = positionInWords(context.rect, context.viewport);
    if (position) contextLines.push(`Element position on screen: ${position}`);

    // Special action hints
    if (context.isDragDrop) contextLines.push(`Special: This is a drag-and-drop action`);
    if (context.isFileUpload) contextLines.push(`Special: User is uploading file(s): ${context.fileNames}`);
    if (context.isPaste) contextLines.push(`Special: User pasted text: "${context.pastedTextPreview}"`);
    if (context.isRightClick) contextLines.push(`Special: User right-clicked to open context menu`);
    if (context.isFormSubmit) contextLines.push(`Special: User submitted a form`);
    if (context.domChange) contextLines.push(`Special: A ${context.domChange.type} appeared after this action: "${context.domChange.label}"`);

    // Previous steps in the workflow for chain understanding
    const workflowContext = previousStepTitles && previousStepTitles.length > 0
      ? `\n\nWorkflow so far (previous steps):\n${previousStepTitles.map((t, i) => `${i + 1}. ${t}`).join('\n')}`
      : '';

    const completion = await anthropic.messages.create({
      model: models.claudeVision,
      max_tokens: 500,
      system: `You are an expert UI analyst creating workflow documentation (like Tango or Scribe).

Look at the screenshot and metadata. Understand EXACTLY what the user did and WHY it matters in the workflow.

Rules:
1. Look at the ACTUAL screenshot — identify the app, page context, and what was interacted with
2. Use visible UI text (button labels, field names, headings) over raw selectors
3. Title: max 8 words, starts with action verb, uses real UI label if visible
4. Description: 1-2 sentences. The FIRST sentence is an instruction that names the element the way the reader sees it AND where it is, using the provided screen position (e.g. 'Click the blue "Save" button at the top right'). Never say "the element".
5. stepType: classify as one of: click, input, navigation, upload, drag-drop, paste, form-submit, context-menu, keyboard, scroll, modal-open, notification, selection
6. isSignificant: false only for trivial scrolls with no new content visible, or accidental double-clicks
7. appName: identify the web app if visible (e.g. "Salesforce", "Shopify", "Notion", "Gmail")

If the screenshot shows a modal/dialog opened, describe the opening. If it shows a notification, describe what it says.

Return ONLY valid JSON — no markdown, no code fences:
{
  "title": "...",
  "description": "...",
  "appName": "..." or null,
  "intent": "one sentence: what is the user trying to accomplish in this step",
  "isSignificant": true or false,
  "stepType": "..."
}`,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: image.mediaType, data: image.base64 },
            },
            {
              type: "text",
              text: `Analyze this screenshot and describe what the user just did.\n\nCaptured metadata:\n${contextLines.join('\n')}${workflowContext}`,
            },
          ],
        },
      ],
    });

    const raw = completion.content[0].type === "text" ? completion.content[0].text.trim() : null;
    if (!raw) return;

    let analysis: VisionAnalysis;
    try {
      const cleaned = raw.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
      analysis = JSON.parse(cleaned);
    } catch {
      console.warn(`[VisionService] Failed to parse Claude response for step ${stepId}:`, raw);
      return;
    }

    // ATOMIC jsonb merge — the old `metadata: {...}` overwrote the whole
    // column, destroying capture geometry (rect/viewport/clickPoint) and the
    // derived-image keys written concurrently by derivativeService.
    const visionMeta = {
      appName: analysis.appName,
      intent: analysis.intent,
      isSignificant: analysis.isSignificant,
      stepType: analysis.stepType,
      visionAnalyzed: true,
    };
    await db.update(steps)
      .set({
        title: analysis.title,
        description: analysis.description,
        metadata: sql`COALESCE(${steps.metadata}, '{}'::jsonb) || ${JSON.stringify(visionMeta)}::jsonb`,
      })
      .where(eq(steps.id, stepId));

    console.log(`[VisionService] Step ${stepId} enriched: "${analysis.title}" (${analysis.stepType})`);
  } catch (err) {
    console.error(`[VisionService] Vision analysis failed for step ${stepId}:`, err);
  }
}

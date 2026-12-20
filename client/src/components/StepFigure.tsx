import { useMemo, useState } from "react";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";

/**
 * StepFigure — renders a step's screenshot with the click guidance drawn at
 * VIEW time from the geometry captured by the extension (Product plan Phase 2).
 * Nothing is burned into pixels: the spotlight, highlight box, numbered marker
 * and chips are layers over the clean full-frame screenshot, so they stay
 * sharp at any size, restyle with branding, and remain editable.
 *
 * Layers (bottom → top):
 *   1. The screenshot (display variant; full frame = the captured viewport)
 *   2. Spotlight: dim overlay with a rounded cut-out around the target rect
 *   3. Highlight box: accent-colored rounded rectangle on the cut-out edge
 *   4. Numbered marker at the real click point (+ one pulse on enter)
 *   5. Chips: typed-value chip for inputs, scroll arrow for scrolls
 *   6. Auto-zoom: CSS transform toward small targets, with a full-frame inset
 *
 * Back-compat: steps without rect+viewport geometry render as a plain image.
 */

export interface StepFigureGeometry {
  rect?: { top: number; left: number; width: number; height: number } | null;
  viewport?: { width: number; height: number; dpr?: number } | null;
  clickPoint?: { x: number; y: number } | null;
  action?: string | null;
  value?: string | null;
}

export type StepFigureZoom = "auto" | "off" | "tight";

interface StepFigureProps {
  imageUrl: string;
  metadata?: any; // step.metadata — geometry fields read defensively
  stepNumber?: number;
  zoom?: StepFigureZoom;
  accentColor?: string;
  /** Animate zoom + marker pulse on mount (shared viewer). */
  animate?: boolean;
  /** Native lazy-loading for below-the-fold figures (Document mode). */
  lazy?: boolean;
  /** Low-res thumb shown blurred underneath until the display image loads. */
  placeholderUrl?: string | null;
  className?: string;
  imgClassName?: string;
}

const PAD_CSS = 12; // spotlight padding around the target rect, in page CSS px

interface ZoomWindow {
  x: number;
  y: number;
  w: number;
  h: number;
  scale: number;
}

function computeZoomWindow(
  mode: StepFigureZoom,
  rect: { top: number; left: number; width: number; height: number } | null | undefined,
  vw: number,
  vh: number,
  clickPoint: { x: number; y: number } | null | undefined
): ZoomWindow | null {
  if (mode === "off" || !rect || rect.width <= 0) return null;

  const widthRatio = rect.width / vw;
  if (mode === "auto" && widthRatio > 0.6) return null;

  let w: number;
  let h: number;
  let cx: number;
  let cy: number;

  if (mode === "tight" || widthRatio < 0.25) {
    // Small target: window = max(2.5x target, 40% of viewport), centred on the
    // click point, clamped to the frame.
    w = Math.max(rect.width * 2.5, vw * 0.4);
    h = Math.max(rect.height * 2.5, vh * 0.4);
    cx = clickPoint?.x ?? rect.left + rect.width / 2;
    cy = clickPoint?.y ?? rect.top + rect.height / 2;
  } else {
    // Medium target: target plus 20% margin.
    w = rect.width * 1.4;
    h = rect.height * 1.4;
    cx = rect.left + rect.width / 2;
    cy = rect.top + rect.height / 2;
  }

  // Force the window to the frame's aspect ratio so the zoom fills the figure.
  const frameAspect = vw / vh;
  if (w / h > frameAspect) h = w / frameAspect;
  else w = h * frameAspect;

  // Never zoom OUT, cap magnification at 3x so it stays readable.
  w = Math.min(Math.max(w, vw / 3), vw);
  h = Math.min(Math.max(h, vh / 3), vh);

  // Clamp the window inside the frame.
  let x = cx - w / 2;
  let y = cy - h / 2;
  x = Math.min(Math.max(x, 0), vw - w);
  y = Math.min(Math.max(y, 0), vh - h);

  const scale = vw / w;
  if (scale <= 1.02) return null;
  return { x, y, w, h, scale };
}

export function StepFigure({
  imageUrl,
  metadata,
  stepNumber,
  zoom = "auto",
  accentColor = "#6366f1",
  animate = false,
  lazy = false,
  placeholderUrl = null,
  className,
  imgClassName,
}: StepFigureProps) {
  const [displayLoaded, setDisplayLoaded] = useState(false);
  const geo: StepFigureGeometry = metadata || {};
  const rect = geo.rect && geo.rect.width > 0 ? geo.rect : null;
  const viewport =
    geo.viewport && geo.viewport.width > 0 && geo.viewport.height > 0
      ? geo.viewport
      : null;

  const vw = viewport?.width ?? 0;
  const vh = viewport?.height ?? 0;
  const hasGeometry = !!(rect && viewport);

  const clickPoint =
    geo.clickPoint ??
    (rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null);

  const zoomWin = useMemo(
    () => (hasGeometry ? computeZoomWindow(zoom, rect, vw, vh, clickPoint) : null),
    [hasGeometry, zoom, rect, vw, vh, clickPoint]
  );

  // Plain image for legacy steps without geometry
  if (!hasGeometry) {
    return (
      <div className={cn("relative overflow-hidden", className)}>
        <img
          src={imageUrl}
          alt=""
          loading={lazy ? "lazy" : undefined}
          className={cn("w-full h-full object-contain", imgClassName)}
        />
      </div>
    );
  }

  const pct = (v: number, total: number) => `${(v / total) * 100}%`;

  // Spotlight cut-out bounds (page CSS px, padded + clamped)
  const cut = {
    x: Math.max(0, rect!.left - PAD_CSS),
    y: Math.max(0, rect!.top - PAD_CSS),
    w: Math.min(vw, rect!.width + PAD_CSS * 2),
    h: Math.min(vh, rect!.height + PAD_CSS * 2),
  };

  const scale = zoomWin?.scale ?? 1;
  // translate% is relative to the wrapper's own size; moving the window centre
  // to the frame centre, then scaling about the centre, keeps it centred.
  const winCenterX = zoomWin ? ((zoomWin.x + zoomWin.w / 2) / vw) * 100 : 50;
  const winCenterY = zoomWin ? ((zoomWin.y + zoomWin.h / 2) / vh) * 100 : 50;
  const transform = zoomWin
    ? `scale(${scale}) translate(${50 - winCenterX}%, ${50 - winCenterY}%)`
    : "none";

  const isInput = (geo.action || metadata?.action) === "input";
  const isScroll = (geo.action || metadata?.action) === "scroll";
  const typedValue = isInput ? metadata?.value ?? null : null;

  const markerX = clickPoint ? (clickPoint.x / vw) * 100 : 50;
  const markerY = clickPoint ? (clickPoint.y / vh) * 100 : 50;

  return (
    <div
      className={cn("relative overflow-hidden bg-muted", className)}
      style={{ aspectRatio: `${vw} / ${vh}` }}
      data-testid="step-figure"
    >
      {/* Zoomable frame: image + all geometry-anchored layers scale together */}
      <motion.div
        className="absolute inset-0"
        initial={animate && zoomWin ? { transform: "none" } : false}
        animate={{ transform }}
        transition={{ duration: animate ? 0.4 : 0, ease: "easeOut" }}
        style={{ transformOrigin: "50% 50%" }}
      >
        {/* Blur-up placeholder: the 320px thumb sits underneath, blurred,
            until the display image finishes loading — then it unmounts so it
            can't show through and doesn't hold an extra decoded bitmap */}
        {placeholderUrl && !displayLoaded && (
          <img
            src={placeholderUrl}
            alt=""
            aria-hidden
            className="absolute inset-0 w-full h-full"
            style={{ filter: "blur(12px)", transform: "scale(1.04)" }}
            draggable={false}
          />
        )}
        <img
          src={imageUrl}
          alt=""
          loading={lazy ? "lazy" : undefined}
          onLoad={() => setDisplayLoaded(true)}
          className={cn("absolute inset-0 w-full h-full", imgClassName)}
          draggable={false}
        />

        {/* 2. Spotlight: dim everything except the target */}
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none"
          viewBox={`0 0 ${vw} ${vh}`}
          preserveAspectRatio="none"
        >
          <defs>
            <mask id={`spot-${stepNumber ?? "x"}-${rect!.left}-${rect!.top}`}>
              <rect x="0" y="0" width={vw} height={vh} fill="white" />
              <rect x={cut.x} y={cut.y} width={cut.w} height={cut.h} rx={10} fill="black" />
            </mask>
          </defs>
          <rect
            x="0"
            y="0"
            width={vw}
            height={vh}
            fill="rgba(15, 23, 42, 0.45)"
            mask={`url(#spot-${stepNumber ?? "x"}-${rect!.left}-${rect!.top})`}
          />
          {/* 3. Highlight box on the cut-out edge */}
          <rect
            x={cut.x}
            y={cut.y}
            width={cut.w}
            height={cut.h}
            rx={10}
            fill="none"
            stroke={accentColor}
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            style={{ filter: `drop-shadow(0 0 6px ${accentColor}99)` }}
          />
        </svg>

        {/* 4. Numbered marker at the click point (counter-scaled to stay 28px) */}
        {clickPoint && (
          <div
            className="absolute pointer-events-none"
            style={{ left: pct(clickPoint.x, vw), top: pct(clickPoint.y, vh) }}
          >
            <div
              className="relative flex items-center justify-center"
              style={{ transform: `translate(-50%, -50%) scale(${1 / scale})` }}
            >
              {animate && (
                <motion.span
                  className="absolute rounded-full"
                  style={{ width: 28, height: 28, backgroundColor: accentColor }}
                  initial={{ scale: 1, opacity: 0.6 }}
                  animate={{ scale: 2.4, opacity: 0 }}
                  transition={{ duration: 0.8, ease: "easeOut", delay: 0.35 }}
                />
              )}
              <span
                className="relative flex items-center justify-center rounded-full text-white font-bold select-none"
                style={{
                  width: 28,
                  height: 28,
                  fontSize: 13,
                  backgroundColor: accentColor,
                  boxShadow: "0 1px 2px rgba(0,0,0,.3), 0 0 0 2px rgba(255,255,255,.9)",
                }}
              >
                {stepNumber ?? "•"}
              </span>
            </div>
          </div>
        )}

        {/* 5a. Typed-value chip anchored under the field */}
        {typedValue && (
          <div
            className="absolute pointer-events-none"
            style={{
              left: pct(rect!.left + rect!.width / 2, vw),
              top: pct(Math.min(rect!.top + rect!.height + 8, vh - 8), vh),
            }}
          >
            <div
              className="rounded-md bg-slate-900/90 text-white px-2.5 py-1 text-xs font-medium whitespace-nowrap shadow-lg"
              style={{ transform: `translate(-50%, 0) scale(${1 / scale})`, transformOrigin: "top center" }}
            >
              Type: <span className="font-mono">{String(typedValue).slice(0, 48)}</span>
            </div>
          </div>
        )}
      </motion.div>

      {/* 5b. Scroll chip (frame-anchored, not zoomed) */}
      {isScroll && (
        <div className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md bg-slate-900/90 text-white px-2.5 py-1 text-xs font-medium shadow-lg pointer-events-none">
          Scroll ↓
        </div>
      )}

      {/* 6. Full-frame inset while zoomed, so the reader keeps page context */}
      {zoomWin && (
        <div
          className="absolute bottom-2 right-2 w-40 rounded-md overflow-hidden border border-white/70 shadow-lg pointer-events-none bg-black/20"
          style={{ aspectRatio: `${vw} / ${vh}` }}
        >
          <img src={imageUrl} alt="" className="absolute inset-0 w-full h-full" draggable={false} />
          <div
            className="absolute border-2 rounded-sm"
            style={{
              borderColor: accentColor,
              left: pct(zoomWin.x, vw),
              top: pct(zoomWin.y, vh),
              width: pct(zoomWin.w, vw),
              height: pct(zoomWin.h, vh),
              boxShadow: "0 0 0 2000px rgba(15,23,42,.35)",
            }}
          />
        </div>
      )}
    </div>
  );
}

/** True when a step has enough geometry for StepFigure's overlay layers. */
export function hasStepGeometry(metadata: any): boolean {
  return !!(
    metadata?.rect?.width > 0 &&
    metadata?.viewport?.width > 0 &&
    metadata?.viewport?.height > 0
  );
}

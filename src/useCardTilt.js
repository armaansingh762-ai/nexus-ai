import { useEffect } from "react";

// Cards that tilt toward the cursor. One delegated listener covers every
// component, so cards don't need wrapping individually.
export const TILT_SELECTOR = [
  ".metric-card",
  ".structure-card",
  ".pattern-card",
  ".business-insight-card",
  ".summary-item",
  ".premium-signal-card",
  ".report-health-card",
  // Findings tilt only while their proof table is closed.
  ".missed-card:not(.is-proof-open)",
].join(",");

const MAX_TILT_DEG = 7;
const EASE = 0.14; // per-frame approach toward the target tilt
const SETTLED = 0.02; // degrees

// The tilt uses the CSS `rotate` property (not `transform`) so it composes
// with framer-motion's inline transforms (entrance + whileHover lift), and
// is eased here rather than with CSS `transition` so the cards' existing
// transitions are left untouched. Perspective lives on the parent, with its
// origin moved to the active card so the vanishing point is that card.
export function useCardTilt() {
  useEffect(() => {
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!finePointer.matches || reducedMotion.matches) return;

    // card -> { rx, ry, tx, ty } current/target rotation (degrees about x/y)
    const tilts = new Map();
    let active = null;
    let frame = 0;

    const tick = () => {
      frame = 0;
      for (const [card, t] of tilts) {
        t.rx += (t.tx - t.rx) * EASE;
        t.ry += (t.ty - t.ry) * EASE;
        const angle = Math.hypot(t.rx, t.ry);

        if (card !== active && angle < SETTLED) {
          card.style.removeProperty("rotate");
          card.classList.remove("is-tilting");
          tilts.delete(card);
          continue;
        }
        card.style.rotate =
          angle < 0.001
            ? "none"
            : `${(t.rx / angle).toFixed(4)} ${(t.ry / angle).toFixed(4)} 0 ${angle.toFixed(3)}deg`;
      }
      if (tilts.size) frame = requestAnimationFrame(tick);
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };

    const release = (card) => {
      const t = tilts.get(card);
      if (t) {
        t.tx = 0;
        t.ty = 0;
      }
      schedule();
    };

    const activate = (card) => {
      active = card;
      const parent = card.parentElement;
      if (parent) {
        const p = parent.getBoundingClientRect();
        const c = card.getBoundingClientRect();
        parent.style.perspective = "1100px";
        parent.style.perspectiveOrigin = `${c.left - p.left + c.width / 2}px ${
          c.top - p.top + c.height / 2
        }px`;
      }
      card.classList.add("is-tilting");
      if (!tilts.has(card)) tilts.set(card, { rx: 0, ry: 0, tx: 0, ty: 0 });
    };

    const onMove = (event) => {
      const card = event.target.closest?.(TILT_SELECTOR) ?? null;
      if (card !== active) {
        if (active) release(active);
        active = null;
        if (card) activate(card);
      }
      if (!active) return;

      const rect = active.getBoundingClientRect();
      const px = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
      const py = Math.min(Math.max((event.clientY - rect.top) / rect.height, 0), 1);
      const t = tilts.get(active);
      // Top edge tips away from the viewer when the cursor is near it, etc.
      t.tx = -(py - 0.5) * 2 * MAX_TILT_DEG;
      t.ty = (px - 0.5) * 2 * MAX_TILT_DEG;
      active.style.setProperty("--glare-x", `${(px * 100).toFixed(1)}%`);
      active.style.setProperty("--glare-y", `${(py * 100).toFixed(1)}%`);
      schedule();
    };

    const onLeaveWindow = () => {
      if (active) release(active);
      active = null;
    };

    document.addEventListener("pointermove", onMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeaveWindow);
    return () => {
      document.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", onLeaveWindow);
      if (frame) cancelAnimationFrame(frame);
      for (const card of tilts.keys()) {
        card.style.removeProperty("rotate");
        card.classList.remove("is-tilting");
      }
    };
  }, []);
}

import { memo } from "react";
import { useActiveSkin, type SkinTimelineMotion } from "../lib/skin.js";
import "./timeline-motion.css";

const ECG_PATH =
  "M 11 0 L 11 72 L 8 78 L 19 85 L 2 93 L 15 100 L 11 106 L 11 196 L 8 202 L 19 209 L 2 217 L 15 224 L 11 230 L 11 340";

const MATRIX_GLYPHS = Array.from({ length: 6 }, () => "0\n1\n▸\n∷\n1\n0\n⟐\n1\n0\n▸\n1\n∷").join("\n");

/**
 * Purely decorative animated overlay for `.turn-work[data-planned-work][data-turn-running]`.
 * Only mounted while a planned turn is actively running (or inside the skin settings preview),
 * so finished turns stay static with zero extra DOM nodes.
 */
export const TimelineRailFx = memo(function TimelineRailFx({ motion }: { motion?: SkinTimelineMotion }) {
  const active = useActiveSkin();
  const kind = motion ?? active.timelineMotion;
  if (kind === "none") return null;

  if (kind === "ecg") {
    return (
      <span className="timeline-rail-fx" data-kind="ecg" aria-hidden="true">
        <svg className="tl-ecg-svg" viewBox="0 0 22 340" preserveAspectRatio="none" fill="none">
          <path d={ECG_PATH} stroke="var(--chat-hairline)" strokeWidth="1.4" />
          <path className="tl-ecg-glow" d={ECG_PATH} stroke="var(--chat-brand)" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  if (kind === "monsoon") {
    return (
      <span className="timeline-rail-fx" data-kind="monsoon" aria-hidden="true">
        <span className="tl-rain r1" />
        <span className="tl-rain r2" />
        <span className="tl-rain r3" />
      </span>
    );
  }

  if (kind === "pixel-snake") {
    return (
      <span className="timeline-rail-fx" data-kind="pixel-snake" aria-hidden="true">
        <span className="tl-snake">
          <i /><i /><i /><i /><i />
        </span>
      </span>
    );
  }

  if (kind === "matrix-rain") {
    return (
      <span className="timeline-rail-fx" data-kind="matrix-rain" aria-hidden="true">
        <span className="tl-matrix-col">{MATRIX_GLYPHS}</span>
      </span>
    );
  }

  return <span className="timeline-rail-fx" data-kind={kind} aria-hidden="true" />;
});

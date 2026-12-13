import React, { useEffect, useRef } from 'react';
import { audioStreamBridge } from '../../../services/audioStream';
import { isLowPerf } from '../../../services/perfTier';
import { usePlayerStore } from '../../../stores/playerStore';

export type SpectrumTheme = 'nous_os' | 'tdr_y2k' | 'te_deck' | 'acid_riso' | 'prismatic';

const PRISM_BAR_COLORS = [
  '#00F0FF', '#00D8FF', '#38BDF8', '#6366F1', '#8B5CF6', '#A855F7', '#D946EF', '#FF2E88',
  '#FB7185', '#F97316', '#F59E0B', '#FACC15', '#A3E635', '#4ADE80', '#2DD4BF', '#00F0FF',
];

/** Segments above `split` (as a share of the bar height) take `high`, the rest `low`;
 *  prismatic paints each bar its own rainbow hue instead. */
interface SpectrumSkin {
  bg: string;
  peak: string;
  bars?: { low: string; high: string; split: number };
}

const SPECTRUM_SKINS: Record<SpectrumTheme, SpectrumSkin> = {
  nous_os: { bg: '#0D0C1C', peak: '#F4F1EA', bars: { low: '#415FD6', high: '#F2B84B', split: 0.38 } },
  tdr_y2k: { bg: '#05060A', peak: '#CCFF00', bars: { low: '#00E5FF', high: '#CCFF00', split: 0.72 } },
  te_deck: { bg: '#0A0D0A', peak: '#FF4F17', bars: { low: '#00C4A7', high: '#FF4F17', split: 0.75 } },
  acid_riso: { bg: '#0B0A0E', peak: '#F5E628', bars: { low: '#FF2A85', high: '#F5E628', split: 0.65 } },
  prismatic: { bg: '#090514', peak: '#FFFFFF' },
};

const BANDS = 16;
const GAP = 2;
const SEG_H = 2;
const SEG_GAP = 1;
const STEP_Y = SEG_H + SEG_GAP;
/** While nothing plays and the bars have settled, check back this often instead of every frame. */
const IDLE_POLL_MS = 500;

/**
 * Live 16-band pixel spectrum drawn straight from the audio frame, with no React re-renders.
 * The loop runs only while the deck is shown and the window visible, and parks itself once
 * playback is paused and the bars have come to rest.
 */
export const PixelSpectrumCanvas: React.FC<{
  theme: SpectrumTheme;
  frameRef: React.MutableRefObject<Float32Array | null>;
  width: number;
  height: number;
  active: boolean;
}> = ({ theme, frameRef, width, height, active }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  // Kept across loop restarts so pausing and resuming doesn't snap the bars.
  const levelsRef = useRef({ smoothed: new Float32Array(BANDS), peaks: new Float32Array(BANDS) });

  useEffect(() => {
    if (!active) return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const { bg, peak, bars } = SPECTRUM_SKINS[theme];
    const { smoothed, peaks } = levelsRef.current;
    const barW = Math.max(2, Math.floor((width - GAP * (BANDS - 1)) / BANDS));
    const startX = Math.floor((width - (barW * BANDS + GAP * (BANDS - 1))) * 0.5);
    const maxSegs = Math.max(2, Math.floor((height - 2) / STEP_Y));
    const segY = (s: number) => height - 2 - (s + 1) * STEP_Y + SEG_GAP;
    let rafId = 0;
    let pollTimer = 0;
    let frameNo = 0;

    const draw = () => {
      // Low-power mode: 30fps is plenty for a 16-bar meter.
      if (isLowPerf() && frameNo++ % 2 === 1) {
        rafId = requestAnimationFrame(draw);
        return;
      }
      const snap = audioStreamBridge.getLatestSnapshot();
      const idle = !isPlaying && !snap.isReceivingFrames;
      const frame = frameRef.current;
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);
      let resting = true;

      for (let i = 0; i < BANDS; i++) {
        let target = 0;
        if (frame && frame.length >= 64) {
          target = ((frame[32 + i * 2] || 0) + (frame[32 + i * 2 + 1] || 0)) * 0.5;
        }
        // Blend in the macro bands so the meter still moves when the fine bands are sparse.
        const tFrac = i / (BANDS - 1);
        const macroEnv = tFrac < 0.33 ? snap.bass : tFrac < 0.66 ? snap.mid : snap.high;
        target = Math.min(1, Math.max(target, macroEnv * 0.72 + snap.energy * 0.18));
        if (idle) target *= 0.25;

        smoothed[i] += (target - smoothed[i]) * (target > smoothed[i] ? 0.42 : 0.16);
        peaks[i] = smoothed[i] > peaks[i] ? smoothed[i] : Math.max(0, peaks[i] - 0.015);

        const litSegs = Math.min(maxSegs, Math.max(1, Math.round(smoothed[i] * maxSegs)));
        const x = startX + i * (barW + GAP);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
        for (let s = 0; s < maxSegs; s++) ctx.fillRect(x, segY(s), barW, SEG_H);
        for (let s = 0; s < litSegs; s++) {
          ctx.fillStyle = !bars ? PRISM_BAR_COLORS[i] : s / maxSegs > bars.split ? bars.high : bars.low;
          ctx.fillRect(x, segY(s), barW, SEG_H);
        }
        if (peaks[i] > 0.08) {
          ctx.fillStyle = peak;
          ctx.fillRect(x, segY(Math.min(maxSegs - 1, Math.floor(peaks[i] * maxSegs))), barW, SEG_H);
          resting = false;
        }
        if (Math.round(smoothed[i] * maxSegs) > 1) resting = false;
      }

      // Paused and drawn flat: the picture can't change until something plays again. (A hidden
      // window gets no animation frames at all, so it simply waits there.)
      if (idle && resting && !document.hidden) pollTimer = window.setTimeout(draw, IDLE_POLL_MS);
      else rafId = requestAnimationFrame(draw);
    };

    draw();
    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(pollTimer);
    };
  }, [active, theme, frameRef, width, height, isPlaying]);

  return (
    <canvas
      ref={canvasRef}
      width={width}
      height={height}
      aria-hidden="true"
      style={{ width: '100%', height, display: 'block', imageRendering: 'pixelated' }}
    />
  );
};

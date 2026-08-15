import React, { useEffect, useRef } from 'react';
import { audioStreamBridge } from '../../services/audioStream';
import { useThemeStore } from '../../stores/themeStore';
import { useNavigationStore } from '../../stores/navigationStore';

export interface MiniTelemetryProps {
  width?: number;
  height?: number;
  className?: string;
}

interface PaletteTokens {
  bg: string;
  border: string;
  inkPrimary: string;
  inkMuted: string;
  accentPrimary: string;
  accentSecondary: string;
  accentTertiary: string;
}

function readPaletteTokens(): PaletteTokens {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      bg: '#0D0F0C',
      border: '#2B3226',
      inkPrimary: '#EAE4D3',
      inkMuted: '#6A7460',
      accentPrimary: '#C8FF00',
      accentSecondary: '#0053FD',
      accentTertiary: '#E2A84B',
    };
  }
  const styles = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;

  return {
    bg: pick('--bg-void', '#0D0F0C'),
    border: pick('--border-hairline', '#2B3226'),
    inkPrimary: pick('--ink-primary', '#EAE4D3'),
    inkMuted: pick('--ink-muted', '#6A7460'),
    accentPrimary: pick('--accent-primary', '#C8FF00'),
    accentSecondary: pick('--accent-secondary', '#0053FD'),
    accentTertiary: pick('--accent-tertiary', '#E2A84B'),
  };
}

const SPARK_LEN = 36;
const BAND_LABELS = ['S', 'B', 'L', 'M', 'U', 'H'];

export const MiniTelemetry: React.FC<MiniTelemetryProps> = ({
  width = 196,
  height = 46,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const theme = useThemeStore((s) => s.theme);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  const tokensRef = useRef<PaletteTokens>(readPaletteTokens());

  useEffect(() => {
    tokensRef.current = readPaletteTokens();
  }, [theme]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Pause rAF in ADHD Hyperfocus (QUIET) mode or when occluded behind FullscreenStage
    if (sensoryLevel === 'hyperfocus' || fullscreenOpen) {
      const pal = tokensRef.current;
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, width, height);

      // Calm static baseline without peripheral motion
      ctx.fillStyle = pal.border;
      ctx.fillRect(6, Math.round(height / 2), width - 12, 1);

      ctx.fillStyle = pal.inkMuted;
      ctx.font = '700 8px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(
        sensoryLevel === 'hyperfocus' ? 'QUIET // TELEMETRY PAUSED' : 'STAGE ACTIVE',
        width / 2,
        Math.round(height / 2) - 5
      );
      ctx.textAlign = 'left';
      return;
    }

    // Pre-allocated zero-GC telemetry history buffers
    const sparkEnergy = new Float32Array(SPARK_LEN);
    const sparkOnset = new Float32Array(SPARK_LEN);
    const bandPeaks = new Float32Array(6);
    let sparkCursor = 0;

    let rafId = 0;
    let lastDrawMs = 0;
    let lastSampleMs = performance.now();
    const targetIntervalMs = 1000 / 30; // ~30fps crisp telemetry without React state churn

    const render = (nowMs: number) => {
      rafId = window.requestAnimationFrame(render);

      if (document.visibilityState === 'hidden') {
        lastSampleMs = nowMs;
        return;
      }

      if (nowMs - lastDrawMs < targetIntervalMs) {
        return;
      }

      const dtSec = Math.min(0.1, Math.max(0.004, (nowMs - lastSampleMs) / 1000));
      lastSampleMs = nowMs;
      lastDrawMs = nowMs;

      const frame = audioStreamBridge.sampleFrame(dtSec);
      const pal = tokensRef.current;

      // Update sparkline ring buffer
      const energy = Math.max(0, Math.min(1, frame[5] || 0));
      const onset = Math.max(0, Math.min(1, frame[16] || 0));
      const bpm = Math.round(frame[24] || 0);
      const beatPhase = frame[25] || 0;

      sparkEnergy[sparkCursor] = energy;
      sparkOnset[sparkCursor] = onset;
      sparkCursor = (sparkCursor + 1) % SPARK_LEN;

      // Background clear
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, width, height);

      // Subtle architectural 4px dot grid
      ctx.fillStyle = pal.border;
      for (let gx = 4; gx < width; gx += 8) {
        for (let gy = 4; gy < height; gy += 8) {
          ctx.fillRect(gx, gy, 1, 1);
        }
      }

      // Left zone: 6-band segmented Bayer-style spectrum (x: 4 .. 78)
      const bandZoneX = 5;
      const bandW = 9;
      const bandGap = 3;
      const meterTop = 5;
      const meterBottom = height - 10;
      const meterH = meterBottom - meterTop;
      const segStep = 3; // 2px lit block + 1px hairline gap

      for (let b = 0; b < 6; b++) {
        const val = Math.max(0, Math.min(1, frame[8 + b] || 0));
        if (val > bandPeaks[b]) {
          bandPeaks[b] = val;
        } else {
          bandPeaks[b] = Math.max(val, bandPeaks[b] - dtSec * 0.65);
        }

        const bx = bandZoneX + b * (bandW + bandGap);
        const litHeight = Math.round(val * meterH);

        for (let sy = 0; sy < meterH; sy += segStep) {
          const py = meterBottom - sy - 2;
          if (sy < litHeight) {
            const frac = sy / meterH;
            if (frac > 0.78) {
              ctx.fillStyle = pal.accentPrimary;
            } else if (frac > 0.45) {
              ctx.fillStyle = pal.accentTertiary;
            } else {
              ctx.fillStyle = pal.accentSecondary;
            }
            // Crisp dither checkerboard on top segment
            if (sy + segStep >= litHeight && ((b + Math.floor(nowMs / 100)) & 1) === 0) {
              ctx.fillRect(bx, py, Math.floor(bandW / 2), 2);
              ctx.fillRect(bx + Math.ceil(bandW / 2) + 1, py, Math.floor(bandW / 2) - 1, 2);
            } else {
              ctx.fillRect(bx, py, bandW, 2);
            }
          } else {
            ctx.fillStyle = pal.border;
            ctx.fillRect(bx, py, bandW, 1);
          }
        }

        // Peak hold hairline tick
        const peakY = meterBottom - Math.max(2, Math.round(bandPeaks[b] * meterH));
        ctx.fillStyle = pal.inkPrimary;
        ctx.fillRect(bx, peakY, bandW, 1);

        // Micro band label
        ctx.fillStyle = pal.inkMuted;
        ctx.font = '7px "JetBrains Mono", monospace';
        ctx.fillText(BAND_LABELS[b], bx + 2, height - 2);
      }

      // Vertical seam separating bands and sparkline
      const splitX = 80;
      ctx.fillStyle = pal.border;
      ctx.fillRect(splitX, 3, 1, height - 6);

      // Right-top readout: BPM + Energy % + Beat LED
      const infoX = splitX + 5;
      const beatFlash = beatPhase < 0.18 && energy > 0.08;
      ctx.fillStyle = beatFlash ? pal.accentPrimary : pal.border;
      ctx.fillRect(infoX, 5, 5, 5);

      ctx.fillStyle = pal.inkPrimary;
      ctx.font = '700 8px "JetBrains Mono", monospace';
      ctx.fillText(bpm > 0 ? `${String(bpm).padStart(3, '0')}BPM` : '---BPM', infoX + 8, 10);

      const nrgPct = String(Math.round(energy * 100)).padStart(2, '0');
      ctx.fillStyle = pal.accentPrimary;
      ctx.fillText(`E:${nrgPct}%`, width - 34, 10);

      // Right-bottom zone: Transient + Energy sparkline
      const sparkX = infoX;
      const sparkW = width - sparkX - 5;
      const sparkTop = 15;
      const sparkBottom = height - 4;
      const sparkH = sparkBottom - sparkTop;

      // Baseline
      ctx.fillStyle = pal.border;
      ctx.fillRect(sparkX, sparkBottom, sparkW, 1);

      const stepX = sparkW / (SPARK_LEN - 1);

      // Transient spikes (vertical hairline bars)
      ctx.fillStyle = pal.accentTertiary;
      for (let i = 0; i < SPARK_LEN; i++) {
        const idx = (sparkCursor + i) % SPARK_LEN;
        const on = sparkOnset[idx];
        if (on > 0.12) {
          const sx = Math.round(sparkX + i * stepX);
          const sh = Math.max(2, Math.round(on * sparkH));
          ctx.fillRect(sx, sparkBottom - sh, 1, sh);
        }
      }

      // Energy polyline
      ctx.strokeStyle = pal.accentPrimary;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      for (let i = 0; i < SPARK_LEN; i++) {
        const idx = (sparkCursor + i) % SPARK_LEN;
        const sx = sparkX + i * stepX;
        const sy = sparkBottom - sparkEnergy[idx] * (sparkH - 2) - 1;
        if (i === 0) {
          ctx.moveTo(sx, sy);
        } else {
          ctx.lineTo(sx, sy);
        }
      }
      ctx.stroke();
    };

    rafId = window.requestAnimationFrame(render);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [width, height, theme, sensoryLevel, fullscreenOpen]);

  return (
    <canvas
      ref={canvasRef}
      className={`pixelated ${className}`}
      aria-label="Live 6-band audio telemetry and transient sparkline"
      style={{
        width,
        height,
        display: 'block',
        border: '1px solid var(--border-strong)',
        background: 'var(--bg-void)',
      }}
    />
  );
};

import React, { useEffect, useMemo, useRef } from 'react';
import { audioStreamBridge } from '../../services/audioStream';
import { useThemeStore } from '../../stores/themeStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { usePlayerStore } from '../../stores/playerStore';
import { useCompactMode } from '../compact/compactMode';
import { isLowPerf } from '../../services/perfTier';

// ============================================================================
// PROCEDURAL GRAPHIC ART ARTIFACTS FOR SYNAPSE
// Authentic Nous Research × Experimental Printmaking visual structures woven
// directly into UI layouts (Bayer pixel dividers, deterministic Lissajous
// harmonic signatures, orbital index diagrams, and live audio spine filament).
// ============================================================================

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Crisp pixel-stepped Bayer dither band divider (replaces boring 1px CSS borders).
 */
export const BayerRule: React.FC<{
  height?: number;
  colorA?: string;
  colorB?: string;
  style?: React.CSSProperties;
}> = ({
  height = 10,
  colorA = 'var(--accent-primary)',
  colorB = 'var(--accent-secondary)',
  style,
}) => {
  // 24-column deterministic Bayer density progression rendered as crisp pixel blocks
  const blocks = useMemo(() => {
    const pattern = [
      1, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0,
      1, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1,
    ];
    return pattern;
  }, []);

  return (
    <div
      aria-hidden="true"
      style={{
        width: '100%',
        height,
        display: 'grid',
        gridTemplateColumns: '140px 1fr 72px',
        alignItems: 'center',
        gap: 0,
        overflow: 'hidden',
        ...style,
      }}
    >
      <div
        style={{
          height: '100%',
          display: 'grid',
          gridTemplateColumns: 'repeat(24, 1fr)',
          gridTemplateRows: 'repeat(2, 1fr)',
        }}
      >
        {blocks.map((on, idx) => (
          <span
            key={idx}
            style={{
              background: on ? (idx % 3 === 0 ? colorB : colorA) : 'transparent',
            }}
          />
        ))}
      </div>
      <div
        style={{
          height: 1,
          background: 'var(--border-strong)',
          opacity: 0.7,
        }}
      />
      <div
        style={{
          height: 4,
          backgroundImage: `repeating-linear-gradient(90deg, ${colorA} 0 4px, transparent 4px 8px)`,
          opacity: 0.75,
        }}
      />
    </div>
  );
};

/**
 * Deterministic mathematical Lissajous / harmonic phase diagram derived from
 * any album or artist ID — gives every record its own bespoke Nous Research
 * computational graphic seal without any fake barcodes or terminal clutter.
 */
export const HarmonicDiagram: React.FC<{
  seed: string;
  size?: number;
  accent?: string;
  secondary?: string;
  style?: React.CSSProperties;
}> = ({
  seed,
  size = 112,
  accent = 'var(--accent-primary)',
  secondary = 'var(--accent-secondary)',
  style,
}) => {
  const { pathMain, pathGhost, nodes, ratioLabel } = useMemo(() => {
    const h = hashSeed(seed);
    const ratios: Array<[number, number]> = [
      [3, 2],
      [4, 3],
      [5, 4],
      [5, 3],
      [7, 4],
      [3, 5],
      [7, 5],
    ];
    const [fx, fy] = ratios[h % ratios.length];
    const phase = ((h >> 4) % 12) * (Math.PI / 6);
    const pts: string[] = [];
    const ghostPts: string[] = [];
    const steps = 140;
    const cx = 50;
    const cy = 50;
    const r = 38;
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * Math.PI * 2;
      const x = cx + Math.sin(fx * t + phase) * r;
      const y = cy + Math.sin(fy * t) * r;
      pts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
      const gx = cx + Math.sin(fx * t + phase + 0.22) * (r * 0.88);
      const gy = cy + Math.sin(fy * t + 0.14) * (r * 0.88);
      ghostPts.push(`${i === 0 ? 'M' : 'L'}${gx.toFixed(1)},${gy.toFixed(1)}`);
    }
    const sampleNodes = [0, 35, 70, 105].map((idx) => {
      const t = (idx / steps) * Math.PI * 2;
      return {
        x: cx + Math.sin(fx * t + phase) * r,
        y: cy + Math.sin(fy * t) * r,
      };
    });
    return {
      pathMain: pts.join(' ') + ' Z',
      pathGhost: ghostPts.join(' ') + ' Z',
      nodes: sampleNodes,
      ratioLabel: `${fx}:${fy}`,
    };
  }, [seed]);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      fill="none"
      style={{ display: 'block', flexShrink: 0, ...style }}
      aria-hidden="true"
    >
      {/* Subtle coordinate circle & axes */}
      <circle cx="50" cy="50" r="44" stroke="var(--border-hairline)" strokeWidth="0.8" strokeDasharray="2 3" />
      <line x1="6" y1="50" x2="94" y2="50" stroke="var(--border-hairline)" strokeWidth="0.7" />
      <line x1="50" y1="6" x2="50" y2="94" stroke="var(--border-hairline)" strokeWidth="0.7" />
      {/* Secondary misregistered plate curve */}
      <path d={pathGhost} stroke={secondary} strokeWidth="1.15" opacity="0.58" />
      {/* Primary Lissajous curve */}
      <path d={pathMain} stroke={accent} strokeWidth="1.35" opacity="0.92" />
      {/* Square harmonic nodes */}
      {nodes.map((n, i) => (
        <rect
          key={i}
          x={n.x - 2}
          y={n.y - 2}
          width="4"
          height="4"
          fill={i % 2 === 0 ? accent : 'var(--ink-primary)'}
        />
      ))}
      <text
        x="94"
        y="96"
        textAnchor="end"
        fill="var(--ink-muted)"
        fontSize="7.5"
        fontFamily="var(--font-mono)"
      >
        {ratioLabel}
      </text>
    </svg>
  );
};

/**
 * Live 6px-wide real-time Bayer-dithered vertical audio filament running along
 * the left book-spine border. Zero React re-renders; pauses cleanly in Calm mode
 * or when Fullscreen Stage is open.
 */
export const SpineAudioFilament: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const theme = useThemeStore((s) => s.theme);
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);
  const isCompact = useCompactMode((s) => s.mode !== 'normal');
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 6;
    const H = 120;
    canvas.width = W;
    canvas.height = H;

    const styles = getComputedStyle(document.documentElement);
    const cPrim = styles.getPropertyValue('--accent-primary').trim() || '#ff5b3c';
    const cSec = styles.getPropertyValue('--accent-secondary').trim() || '#3b6bff';
    const cTert = styles.getPropertyValue('--accent-tertiary').trim() || '#f0b443';
    const cBg = styles.getPropertyValue('--bg-surface-solid').trim() || '#191727';

    const drawStatic = () => {
      ctx.fillStyle = cBg;
      ctx.fillRect(0, 0, W, H);
      for (let y = 0; y < H; y += 4) {
        ctx.fillStyle = y % 12 === 0 ? cSec : cPrim;
        ctx.globalAlpha = 0.25;
        ctx.fillRect(1, y, 4, 2);
      }
      ctx.globalAlpha = 1;
    };

    if (!isPlaying || isCompact || fullscreenOpen || sensoryLevel === 'hyperfocus' || isLowPerf()) {
      drawStatic();
      return;
    }

    let rafId = 0;
    let lastDraw = 0;
    const bayer4 = [
      [0, 8, 2, 10],
      [12, 4, 14, 6],
      [3, 11, 1, 9],
      [15, 7, 13, 5],
    ];

    const loop = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      rafId = requestAnimationFrame(loop);
      if (now - lastDraw < 42) return; // ~24fps
      const dt = Math.min(0.1, (now - (lastDraw || now)) / 1000);
      lastDraw = now;

      const frame = audioStreamBridge.sampleFrame(dt);
      const energy = Math.min(1, frame[5] * 0.9 + frame[4] * 0.45);
      const t = now * 0.0018;

      ctx.fillStyle = cBg;
      ctx.fillRect(0, 0, W, H);

      for (let y = 0; y < H; y += 2) {
        const ny = y / H;
        const bIdx = Math.min(5, Math.floor((1 - ny) * 6));
        const bandVal = frame[8 + bIdx] ?? 0;
        const wave = 0.5 + 0.5 * Math.sin(ny * 10.0 - t * 2.2 + bandVal * 3.0);
        const level = Math.min(1, 0.14 + energy * 0.45 + bandVal * 0.72 * wave);

        for (let x = 0; x < W; x += 2) {
          const thresh = (bayer4[(y >> 1) & 3][(x >> 1) & 3] + 0.5) / 16;
          if (level > thresh) {
            ctx.fillStyle = level > 0.76 ? cTert : level > 0.48 ? cPrim : cSec;
            ctx.fillRect(x, y, 2, 2);
          }
        }
      }
    };

    const onVis = () => {
      if (!document.hidden && !rafId) {
        lastDraw = 0;
        rafId = requestAnimationFrame(loop);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    if (!document.hidden) rafId = requestAnimationFrame(loop);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [sensoryLevel, theme, fullscreenOpen, isCompact, isPlaying]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pixelated"
      style={{
        position: 'absolute',
        top: 0,
        right: 0,
        width: 5,
        height: '100%',
        pointerEvents: 'none',
        opacity: 0.9,
      }}
    />
  );
};

/**
 * Tiny live 24x24 real-time pixelated color tile embedded inside the Fullscreen
 * Stage button — gives a living miniature window into the generative engine!
 */
export const LivePixelSwatch: React.FC<{ size?: number }> = ({ size = 22 }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sensoryLevel = useThemeStore((s) => s.sensoryLevel);
  const albumPalette5 = useThemeStore((s) => s.activeAlbumPalette5);
  const fullscreenOpen = useNavigationStore((s) => s.fullscreenOpen);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const N = 8;
    canvas.width = N;
    canvas.height = N;

    const toCss = (rgb: [number, number, number]) =>
      `rgb(${Math.round(rgb[0] * 255)},${Math.round(rgb[1] * 255)},${Math.round(rgb[2] * 255)})`;

    const pal =
      albumPalette5.length >= 5
        ? albumPalette5.map(toCss)
        : ['#14121f', '#3b6bff', '#ff5b3c', '#f0b443', '#f5efe4'];

    const render = (t: number, energy: number) => {
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const v =
            0.5 +
            0.35 * Math.sin(x * 0.85 + t * 1.6) * Math.cos(y * 0.85 - t * 1.1) +
            0.25 * Math.sin((x + y) * 0.7 - t * 2.1 + energy * 2.5);
          const idx = Math.max(0, Math.min(4, Math.floor(v * 4.99)));
          ctx.fillStyle = pal[idx];
          ctx.fillRect(x, y, 1, 1);
        }
      }
    };

    if (fullscreenOpen || sensoryLevel === 'hyperfocus') {
      render(1.4, 0.25);
      return;
    }

    let rafId = 0;
    let last = 0;
    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      if (now - last < 75) return;
      last = now;
      const snap = audioStreamBridge.getLatestSnapshot();
      render(now * 0.001, snap.energy);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [albumPalette5, sensoryLevel, fullscreenOpen]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pixelated"
      style={{
        width: size,
        height: size,
        border: '1px solid rgba(255,255,255,0.45)',
        display: 'block',
        flexShrink: 0,
      }}
    />
  );
};

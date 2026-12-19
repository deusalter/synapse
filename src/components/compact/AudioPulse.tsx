import React, { useEffect, useRef } from 'react';
import { audioStreamBridge } from '../../services/audioStream';
import { usePlayerStore } from '../../stores/playerStore';

/**
 * A quiet spectrum drawn from the real analysis frames (32 Bark bands, indices
 * 32..63) plus a bass/onset level written to `--pulse` on the host element, which
 * the CSS uses for a soft glow behind the artwork. Stops drawing once paused and
 * settled, and never animates under prefers-reduced-motion.
 */
export const AudioPulse: React.FC<{ className?: string; hostRef: React.RefObject<HTMLElement | null> }> = ({
  className,
  hostRef,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isPlaying = usePlayerStore((s) => s.isPlaying);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const ctx = canvas.getContext('2d');
    if (!ctx || reduced) {
      hostRef.current?.style.setProperty('--pulse', '0');
      return;
    }

    const levels = new Float32Array(32);
    let raf = 0;
    let last = performance.now();
    let quietFrames = 0;
    let color = '';
    let colorAt = 0;
    let cachedW = Math.max(1, Math.round(canvas.clientWidth * Math.min(2, window.devicePixelRatio || 1)));
    let cachedH = Math.max(1, Math.round(canvas.clientHeight * Math.min(2, window.devicePixelRatio || 1)));
    canvas.width = cachedW;
    canvas.height = cachedH;

    // Cache dimensions via ResizeObserver instead of reading clientWidth/clientHeight
    // after --pulse style mutation inside rAF (eliminates forced synchronous layout/frame).
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      cachedW = Math.max(1, Math.round(rect.width * dpr));
      cachedH = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== cachedW || canvas.height !== cachedH) {
        canvas.width = cachedW;
        canvas.height = cachedH;
      }
    });
    ro.observe(canvas);

    const draw = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const frame = audioStreamBridge.sampleFrame(dt);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = cachedW;
      const h = cachedH;
      if (now - colorAt > 1000 || !color) {
        color = getComputedStyle(canvas).color || '#fff';
        colorAt = now;
      }

      let peak = 0;
      for (let i = 0; i < 32; i++) {
        const target = isPlaying ? Math.min(1, frame[32 + i] ?? 0) : 0;
        levels[i] += (target - levels[i]) * (target > levels[i] ? 0.45 : 0.12);
        if (levels[i] > peak) peak = levels[i];
      }

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = color;
      const gap = Math.max(1, Math.round(dpr));
      const barW = (w - gap * 31) / 32;
      for (let i = 0; i < 32; i++) {
        const bh = Math.max(dpr, levels[i] * h);
        ctx.globalAlpha = 0.22 + levels[i] * 0.5;
        ctx.fillRect(i * (barW + gap), h - bh, barW, bh);
      }
      ctx.globalAlpha = 1;

      const pulse = isPlaying ? Math.min(1, (frame[9] ?? 0) * 0.7 + (frame[16] ?? 0) * 0.5) : 0;
      hostRef.current?.style.setProperty('--pulse', pulse.toFixed(3));

      quietFrames = !isPlaying && peak < 0.004 ? quietFrames + 1 : 0;
      if (quietFrames > 10 || document.hidden) {
        raf = 0;
        return;
      }
      raf = requestAnimationFrame(draw);
    };

    const start = () => {
      if (!raf && !document.hidden) {
        last = performance.now();
        raf = requestAnimationFrame(draw);
      }
    };
    start();
    document.addEventListener('visibilitychange', start);
    return () => {
      ro.disconnect();
      document.removeEventListener('visibilitychange', start);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [isPlaying, hostRef]);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
};

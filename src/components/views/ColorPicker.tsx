import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePresence } from '../../hooks/usePresence';
import { parseHex, toHex } from '../../services/customPalette';

/* ===========================================================================
   IN-APP COLOR PICKER
   A themed popover (saturation/value field, hue rail, hex field, quick swatches)
   that replaces the OS color dialog so picking a color looks like Synapse.
   =========================================================================== */

type Hsv = { h: number; s: number; v: number };

function rgbToHsv(r: number, g: number, b: number): Hsv {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToHex({ h, s, v }: Hsv): string {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return toHex([(r + m) * 255, (g + m) * 255, (b + m) * 255]);
}

function hexToHsv(hex: string): Hsv | null {
  const rgb = parseHex(hex);
  return rgb ? rgbToHsv(rgb[0], rgb[1], rgb[2]) : null;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

const POPOVER_W = 236;

interface ColorPickerProps {
  value: string;
  label: string;
  disabled?: boolean;
  /** Other colors worth one click (e.g. the rest of the palette). */
  swatches?: string[];
  onChange: (hex: string) => void;
}

export const ColorPicker: React.FC<ColorPickerProps> = ({ value, label, disabled, swatches = [], onChange }) => {
  const [open, setOpen] = useState(false);
  const presence = usePresence(open, 120);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const openValueRef = useRef(value);

  // Keep hue/saturation stable while dragging through greys and black, where hex loses them.
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value) ?? { h: 0, s: 0, v: 0 });
  const lastEmitted = useRef(value);
  useEffect(() => {
    if (value.toLowerCase() === lastEmitted.current.toLowerCase()) return;
    lastEmitted.current = value;
    const next = hexToHsv(value);
    if (next) setHsv((prev) => ({ h: next.s === 0 || next.v === 0 ? prev.h : next.h, s: next.v === 0 ? prev.s : next.s, v: next.v }));
  }, [value]);

  // Coalesce drag updates to one per frame.
  const rafRef = useRef(0);
  const pendingRef = useRef<string | null>(null);
  const emit = useCallback(
    (next: Hsv) => {
      setHsv(next);
      const hex = hsvToHex(next);
      lastEmitted.current = hex;
      pendingRef.current = hex;
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        if (pendingRef.current) onChange(pendingRef.current);
        pendingRef.current = null;
      });
    },
    [onChange]
  );
  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

  const place = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const popH = popRef.current?.offsetHeight ?? 300;
    const below = r.bottom + 6;
    const top = below + popH > window.innerHeight - 8 ? Math.max(8, r.top - 6 - popH) : below;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - POPOVER_W - 8);
    setPos({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!presence.mounted) return;
    place();
  }, [presence.mounted, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open, place]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-color-trigger
        aria-label={`${label} color`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={disabled ? undefined : `Pick ${label.toLowerCase()} color`}
        onClick={() => {
          if (!open) openValueRef.current = value;
          setOpen((o) => !o);
        }}
        style={{
          width: 34,
          height: 28,
          padding: 3,
          border: `1px solid ${open ? 'var(--accent-primary)' : 'var(--border-strong)'}`,
          background: 'var(--bg-surface-solid)',
          borderRadius: 'var(--radius-btn)',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.6 : 1,
          transition: 'border-color 140ms ease',
        }}
      >
        <span
          style={{
            display: 'block',
            width: '100%',
            height: '100%',
            background: value,
            borderRadius: 'calc(var(--radius-btn) * 0.6)',
            boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.08)',
          }}
        />
      </button>

      {presence.mounted &&
        createPortal(
          <div
            ref={popRef}
            role="dialog"
            aria-label={`${label} color`}
            data-color-popover
            className={`synapse-panel ${presence.closing ? 'synapse-popover-exit' : 'synapse-popover-enter'}`}
            style={{
              position: 'fixed',
              left: pos?.left ?? -9999,
              top: pos?.top ?? -9999,
              width: POPOVER_W,
              zIndex: 1200,
              padding: 10,
              display: 'flex',
              flexDirection: 'column',
              gap: 9,
              background: 'var(--bg-surface-solid)',
              boxShadow: '0 14px 40px rgba(0,0,0,0.5)',
              transformOrigin: 'top left',
            }}
          >
            <SatValField hsv={hsv} onChange={emit} />
            <HueRail hsv={hsv} onChange={emit} />
            <HexRow
              value={hsvToHex(hsv)}
              original={openValueRef.current}
              onRevert={() => {
                const back = hexToHsv(openValueRef.current);
                if (back) emit(back);
              }}
              onCommit={(hex) => {
                const next = hexToHsv(hex);
                if (next) emit({ ...next, h: next.s === 0 ? hsv.h : next.h });
              }}
            />
            {swatches.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {Array.from(new Set(swatches.map((s) => s.toLowerCase()))).map((s) => (
                  <button
                    key={s}
                    type="button"
                    title={s}
                    aria-label={`Use ${s}`}
                    onClick={() => {
                      const next = hexToHsv(s);
                      if (next) emit(next);
                    }}
                    style={{
                      width: 20,
                      height: 20,
                      padding: 0,
                      background: s,
                      border: '1px solid var(--border-strong)',
                      borderRadius: 'calc(var(--radius-btn) * 0.6)',
                      cursor: 'pointer',
                    }}
                  />
                ))}
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
};

/* ------------------------------------------------------------------------- */

function useDrag(onPoint: (x: number, y: number, rect: DOMRect) => void) {
  return useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const el = e.currentTarget;
      el.setPointerCapture(e.pointerId);
      const rect = el.getBoundingClientRect();
      onPoint(e.clientX, e.clientY, rect);
      const move = (ev: PointerEvent) => onPoint(ev.clientX, ev.clientY, rect);
      const up = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    },
    [onPoint]
  );
}

const thumbStyle = (left: string, top: string, fill: string): React.CSSProperties => ({
  position: 'absolute',
  left,
  top,
  width: 12,
  height: 12,
  marginLeft: -6,
  marginTop: -6,
  background: fill,
  border: '2px solid #fff',
  outline: '1px solid rgba(0,0,0,0.6)',
  borderRadius: 'calc(var(--radius-btn) * 0.5)',
  pointerEvents: 'none',
});

const SatValField: React.FC<{ hsv: Hsv; onChange: (h: Hsv) => void }> = ({ hsv, onChange }) => {
  const onPoint = useCallback(
    (x: number, y: number, r: DOMRect) =>
      onChange({ h: hsv.h, s: clamp01((x - r.left) / r.width), v: clamp01(1 - (y - r.top) / r.height) }),
    [hsv.h, onChange]
  );
  const onPointerDown = useDrag(onPoint);
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const d: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step],
    };
    const delta = d[e.key];
    if (!delta) return;
    e.preventDefault();
    onChange({ h: hsv.h, s: clamp01(hsv.s + delta[0]), v: clamp01(hsv.v + delta[1]) });
  };
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label="Saturation and brightness"
      aria-valuetext={`saturation ${Math.round(hsv.s * 100)}%, brightness ${Math.round(hsv.v * 100)}%`}
      data-color-field
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      style={{
        position: 'relative',
        height: 132,
        cursor: 'crosshair',
        touchAction: 'none',
        borderRadius: 'calc(var(--radius-btn) * 0.6)',
        border: '1px solid var(--border-strong)',
        background: `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, ${hsvToHex({ h: hsv.h, s: 1, v: 1 })})`,
      }}
    >
      <span style={thumbStyle(`${hsv.s * 100}%`, `${(1 - hsv.v) * 100}%`, hsvToHex(hsv))} />
    </div>
  );
};

const HUE_GRADIENT =
  'linear-gradient(to right, #f00 0%, #ff0 16.66%, #0f0 33.33%, #0ff 50%, #00f 66.66%, #f0f 83.33%, #f00 100%)';

const HueRail: React.FC<{ hsv: Hsv; onChange: (h: Hsv) => void }> = ({ hsv, onChange }) => {
  const onPoint = useCallback(
    (x: number, _y: number, r: DOMRect) => onChange({ ...hsv, h: Math.min(359.9, clamp01((x - r.left) / r.width) * 360) }),
    [hsv, onChange]
  );
  const onPointerDown = useDrag(onPoint);
  return (
    <div
      role="slider"
      tabIndex={0}
      aria-label="Hue"
      aria-valuemin={0}
      aria-valuemax={360}
      aria-valuenow={Math.round(hsv.h)}
      data-color-hue
      onPointerDown={onPointerDown}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 15 : 2;
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const h = (hsv.h + (e.key === 'ArrowLeft' ? -step : step) + 360) % 360;
        onChange({ ...hsv, h });
      }}
      style={{
        position: 'relative',
        height: 12,
        cursor: 'ew-resize',
        touchAction: 'none',
        borderRadius: 'calc(var(--radius-btn) * 0.5)',
        border: '1px solid var(--border-strong)',
        background: HUE_GRADIENT,
      }}
    >
      <span style={thumbStyle(`${(hsv.h / 360) * 100}%`, '50%', hsvToHex({ h: hsv.h, s: 1, v: 1 }))} />
    </div>
  );
};

const HexRow: React.FC<{
  value: string;
  original: string;
  onCommit: (hex: string) => void;
  onRevert: () => void;
}> = ({ value, original, onCommit, onRevert }) => {
  const [text, setText] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(value);
  }, [value]);
  const changed = original.toLowerCase() !== value.toLowerCase();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <div
        style={{
          display: 'flex',
          width: 40,
          height: 26,
          flexShrink: 0,
          border: '1px solid var(--border-strong)',
          borderRadius: 'calc(var(--radius-btn) * 0.6)',
          overflow: 'hidden',
        }}
      >
        <button
          type="button"
          onClick={onRevert}
          disabled={!changed}
          title={changed ? `Revert to ${original}` : 'Original color'}
          aria-label="Revert to original color"
          style={{ flex: 1, padding: 0, border: 'none', background: original, cursor: changed ? 'pointer' : 'default' }}
        />
        <span style={{ flex: 1, background: value }} />
      </div>
      <input
        className="synapse-input font-mono"
        value={text}
        spellCheck={false}
        aria-label="Hex color"
        onFocus={() => (focused.current = true)}
        onBlur={() => {
          focused.current = false;
          setText(value);
        }}
        onChange={(e) => {
          setText(e.target.value);
          if (e.target.value.replace('#', '').length === 6 && parseHex(e.target.value)) onCommit(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
        style={{ flex: 1, minWidth: 0, padding: '5px 8px', fontSize: 11.5 }}
      />
    </div>
  );
};

import React, { useMemo } from 'react';

export interface BarcodeStampProps {
  seed: string;
  label?: string;
  compact?: boolean;
}

function fnv1a32(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function nextRand(state: { s: number }): number {
  state.s = (state.s + 0x6d2b79f5) | 0;
  let t = Math.imul(state.s ^ (state.s >>> 15), 1 | state.s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

interface BarRect {
  x: number;
  w: number;
  guard: boolean;
}

export const BarcodeStamp: React.FC<BarcodeStampProps> = ({
  seed,
  label,
  compact = false,
}) => {
  const { bars, totalWidth, pressingCode } = useMemo(() => {
    const hash = fnv1a32(seed || 'SYNAPSE-PRESSING');
    const hex4 = (hash & 0xffff).toString(16).toUpperCase().padStart(4, '0');
    const yearTag = String(20 + (hash % 10)).padStart(2, '0');
    const code = label?.trim() || `SYN-${hex4}-${yearTag}`;

    const rng = { s: hash || 0x51a95e };
    const result: BarRect[] = [];
    let cursor = 0;

    // Left guard bars
    result.push({ x: cursor, w: 1, guard: true });
    cursor += 2;
    result.push({ x: cursor, w: 1, guard: true });
    cursor += 3;

    const moduleCount = compact ? 18 : 28;
    const midIdx = Math.floor(moduleCount / 2);

    for (let i = 0; i < moduleCount; i++) {
      if (i === midIdx) {
        // Center divider guard
        result.push({ x: cursor, w: 1, guard: true });
        cursor += 2;
        result.push({ x: cursor, w: 1, guard: true });
        cursor += 3;
      }

      const r1 = nextRand(rng);
      const r2 = nextRand(rng);
      const barW = r1 > 0.78 ? 3 : r1 > 0.42 ? 2 : 1;
      const gapW = r2 > 0.75 ? 3 : r2 > 0.35 ? 2 : 1;

      result.push({ x: cursor, w: barW, guard: false });
      cursor += barW + gapW;
    }

    // Right guard bars
    result.push({ x: cursor, w: 1, guard: true });
    cursor += 2;
    result.push({ x: cursor, w: 1, guard: true });
    cursor += 1;

    return {
      bars: result,
      totalWidth: cursor,
      pressingCode: code,
    };
  }, [seed, label, compact]);

  const svgHeight = compact ? 18 : 28;
  const barHeight = compact ? 13 : 21;
  const guardHeight = compact ? 17 : 26;

  return (
    <div
      style={{
        display: 'inline-flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: compact ? 2 : 3,
        padding: compact ? '3px 5px' : '5px 7px',
        border: '1px solid var(--border-hairline)',
        background: 'var(--bg-void)',
        color: 'var(--ink-secondary)',
        maxWidth: '100%',
      }}
    >
      <svg
        viewBox={`0 0 ${totalWidth} ${svgHeight}`}
        width={compact ? Math.min(110, totalWidth * 1.35) : Math.min(168, totalWidth * 1.45)}
        height={svgHeight}
        shapeRendering="crispEdges"
        aria-hidden="true"
        style={{ display: 'block', width: '100%', height: svgHeight }}
      >
        {bars.map((bar, idx) => (
          <rect
            key={idx}
            x={bar.x}
            y={0}
            width={bar.w}
            height={bar.guard ? guardHeight : barHeight}
            fill="currentColor"
          />
        ))}
      </svg>
      <div
        className="font-mono"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          fontSize: compact ? 8 : 9,
          lineHeight: 1,
          letterSpacing: '0.1em',
          color: 'var(--ink-muted)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        <span>{pressingCode}</span>
        {!compact && <span style={{ color: 'var(--border-strong)' }}>▮▮</span>}
      </div>
    </div>
  );
};

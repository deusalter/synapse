import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const style = window.getComputedStyle(cur);
    const oy = style.overflowY;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && cur !== document.body) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return document.scrollingElement as HTMLElement | null;
}

function getOffsetWithinScrollParent(el: HTMLElement, scroller: HTMLElement): number {
  const elRect = el.getBoundingClientRect();
  const scRect = scroller.getBoundingClientRect();
  return elRect.top - scRect.top + scroller.scrollTop;
}

export interface VirtualListProps<T> {
  items: readonly T[];
  itemHeight: number;
  overscan?: number;
  /** Below this count, render directly with zero virtualization overhead. */
  threshold?: number;
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  /** Optional explicit scroll parent; otherwise automatically discovers nearest scrollable ancestor. */
  scrollElement?: HTMLElement | null;
}

export function VirtualList<T>({
  items,
  itemHeight,
  overscan = 8,
  threshold = 48,
  getKey,
  renderItem,
  className,
  style,
  scrollElement,
}: VirtualListProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const enabled = items.length > threshold;

  const [range, setRange] = useState<{ startIdx: number; endIdx: number }>({
    startIdx: 0,
    endIdx: Math.min(items.length, Math.ceil(900 / itemHeight) + overscan * 2),
  });

  useEffect(() => {
    if (!enabled) return;
    const container = containerRef.current;
    if (!container) return;
    const scroller = scrollElement ?? findScrollParent(container);
    if (!scroller) return;

    let rafId = 0;

    const update = () => {
      if (container.offsetParent === null) return; // hidden via display:none
      const viewportH = scroller.clientHeight || 900;
      const scrollTop = scroller.scrollTop;
      // Always compute current offset so height changes in siblings above never cause stale gaps
      const offsetTop = getOffsetWithinScrollParent(container, scroller);
      const total = items.length;
      const relScroll = Math.max(0, scrollTop - offsetTop);
      const startIdx = Math.max(0, Math.floor(relScroll / itemHeight) - overscan);
      const visibleCount = Math.ceil(viewportH / itemHeight) + overscan * 2;
      const endIdx = Math.min(total, startIdx + Math.max(visibleCount, 12));
      setRange((prev) =>
        prev.startIdx === startIdx && prev.endIdx === endIdx ? prev : { startIdx, endIdx }
      );
    };

    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        update();
      });
    };

    update();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => update());
    ro.observe(scroller);
    ro.observe(container);
    if (scroller.firstElementChild && scroller.firstElementChild !== container) {
      ro.observe(scroller.firstElementChild);
    }
    if (container.parentElement && container.parentElement !== scroller && container.parentElement !== scroller.firstElementChild) {
      ro.observe(container.parentElement);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener('scroll', onScroll);
      ro.disconnect();
    };
  }, [enabled, scrollElement, items.length, itemHeight, overscan]);

  if (!enabled) {
    return (
      <div ref={containerRef} className={className} style={style}>
        {items.map((item, i) => (
          <React.Fragment key={getKey(item, i)}>{renderItem(item, i)}</React.Fragment>
        ))}
      </div>
    );
  }

  const total = items.length;
  const startIdx = Math.min(range.startIdx, total);
  const endIdx = Math.min(range.endIdx, total);

  const padTop = startIdx * itemHeight;
  const padBottom = Math.max(0, (total - endIdx) * itemHeight);

  const slice: React.ReactNode[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    slice.push(<React.Fragment key={getKey(items[i], i)}>{renderItem(items[i], i)}</React.Fragment>);
  }

  return (
    <div
      ref={containerRef}
      className={className}
      style={{
        ...style,
        paddingTop: padTop,
        paddingBottom: padBottom,
      }}
    >
      {slice}
    </div>
  );
}

export interface VirtualGridProps<T> {
  items: readonly T[];
  minColumnWidth: number;
  gap: number;
  /** Extra height beyond the square cover width for title/artist/badges before first measurement. */
  footerHeightEstimate?: number;
  overscanRows?: number;
  /** Below this count, render directly with CSS Grid and zero virtualization overhead. */
  threshold?: number;
  getKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export function VirtualGrid<T>({
  items,
  minColumnWidth,
  gap,
  footerHeightEstimate = 84,
  overscanRows = 3,
  threshold = 42,
  getKey,
  renderItem,
  className,
  style,
}: VirtualGridProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sampleCellRef = useRef<HTMLDivElement | null>(null);
  const enabled = items.length > threshold;

  const [measuredRowHeight, setMeasuredRowHeight] = useState<number>(0);
  const measuredRowHeightRef = useRef(0);
  measuredRowHeightRef.current = measuredRowHeight;

  const [gridRange, setGridRange] = useState<{
    columns: number;
    rowStride: number;
    startRow: number;
    endRow: number;
    width: number;
  }>(() => {
    const cols = Math.max(1, Math.floor((1120 + gap) / (minColumnWidth + gap)));
    const cw = Math.max(minColumnWidth, (1120 - gap * (cols - 1)) / cols);
    const stride = Math.ceil(cw + footerHeightEstimate) + gap;
    return {
      columns: cols,
      rowStride: stride,
      startRow: 0,
      endRow: Math.min(Math.ceil(items.length / cols), Math.ceil(900 / stride) + overscanRows * 2),
      width: 1120,
    };
  });

  useEffect(() => {
    if (!enabled) return;
    const container = containerRef.current;
    if (!container) return;
    const scroller = findScrollParent(container);
    if (!scroller) return;

    let rafId = 0;

    const update = (fromResize = false) => {
      if (container.offsetParent === null) return; // hidden via display:none
      const width = container.clientWidth || 1120;
      const viewportH = scroller.clientHeight || 900;
      const scrollTop = scroller.scrollTop;
      // Always compute current offset so sibling header/banner growth above never drifts the window
      const offsetTop = getOffsetWithinScrollParent(container, scroller);
      // Capture card height on initial reveal OR when ResizeObserver detects a theme/font/card resize
      if ((measuredRowHeightRef.current === 0 || fromResize) && sampleCellRef.current) {
        const h = sampleCellRef.current.getBoundingClientRect().height;
        if (h > 40) {
          const nextH = Math.ceil(h);
          if (Math.abs(nextH - measuredRowHeightRef.current) >= 2) {
            measuredRowHeightRef.current = nextH;
            setMeasuredRowHeight(nextH);
          }
        }
      }
      const columns = Math.max(1, Math.floor((width + gap) / (minColumnWidth + gap)));
      const cardWidth = Math.max(minColumnWidth, (width - gap * (columns - 1)) / columns);
      const itemH =
        measuredRowHeightRef.current > 40
          ? measuredRowHeightRef.current
          : Math.ceil(cardWidth + footerHeightEstimate);
      const rowStride = itemH + gap;
      const totalRows = Math.ceil(items.length / columns);
      const relScroll = Math.max(0, scrollTop - offsetTop);
      const startRow = Math.max(0, Math.floor(relScroll / rowStride) - overscanRows);
      const visibleRows = Math.ceil(viewportH / rowStride) + overscanRows * 2;
      const endRow = Math.min(totalRows, startRow + Math.max(visibleRows, 4));
      setGridRange((prev) =>
        prev.columns === columns &&
        prev.rowStride === rowStride &&
        prev.startRow === startRow &&
        prev.endRow === endRow &&
        Math.abs(prev.width - width) < 2
          ? prev
          : { columns, rowStride, startRow, endRow, width }
      );
    };

    const onScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        update();
      });
    };

    update(true);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => update(true));
    ro.observe(scroller);
    ro.observe(container);
    if (sampleCellRef.current) ro.observe(sampleCellRef.current);
    if (scroller.firstElementChild && scroller.firstElementChild !== container) {
      ro.observe(scroller.firstElementChild);
    }
    if (container.parentElement && container.parentElement !== scroller && container.parentElement !== scroller.firstElementChild) {
      ro.observe(container.parentElement);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scroller.removeEventListener('scroll', onScroll);
      ro.disconnect();
    };
  }, [enabled, items.length, minColumnWidth, gap, footerHeightEstimate, overscanRows, measuredRowHeight]);

  const { columns, rowStride, width } = gridRange;

  // Measure the real rendered card height only when column count or container width changes,
  // avoiding mid-scroll height churn when titles wrap differently across rows.
  const lastMeasuredLayoutRef = useRef<{ columns: number; width: number }>({ columns: 0, width: 0 });
  useLayoutEffect(() => {
    if (!enabled) return;
    const prev = lastMeasuredLayoutRef.current;
    if (
      measuredRowHeightRef.current > 40 &&
      prev.columns === columns &&
      Math.abs(prev.width - width) < 2
    ) {
      return;
    }
    const cell = sampleCellRef.current;
    if (!cell) return;
    const h = cell.getBoundingClientRect().height;
    if (h > 40) {
      lastMeasuredLayoutRef.current = { columns, width };
      const nextH = Math.ceil(h);
      if (Math.abs(nextH - measuredRowHeightRef.current) >= 2) {
        setMeasuredRowHeight(nextH);
      }
    }
  }, [enabled, columns, width, items.length]);

  if (!enabled) {
    return (
      <div
        ref={containerRef}
        className={className}
        style={{
          display: 'grid',
          gridTemplateColumns: `repeat(auto-fill, minmax(${minColumnWidth}px, 1fr))`,
          gap,
          ...style,
        }}
      >
        {items.map((item, i) => (
          <React.Fragment key={getKey(item, i)}>{renderItem(item, i)}</React.Fragment>
        ))}
      </div>
    );
  }

  const totalRows = Math.ceil(items.length / columns);
  const startRow = Math.min(gridRange.startRow, totalRows);
  const endRow = Math.min(gridRange.endRow, totalRows);

  const startIdx = startRow * columns;
  const endIdx = Math.min(items.length, endRow * columns);

  const padTop = startRow * rowStride;
  const padBottom = Math.max(0, (totalRows - endRow) * rowStride);

  // Wrap every grid item consistently in a <div> so scrolling never changes an item's
  // element type (Fragment <-> div), avoiding card unmount/remount flicker.
  const slice: React.ReactNode[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const key = getKey(items[i], i);
    slice.push(
      <div key={key} ref={i === startIdx ? sampleCellRef : undefined} style={{ minWidth: 0 }}>
        {renderItem(items[i], i)}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={className}
      style={{
        ...style,
        display: 'grid',
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        gap,
        paddingTop: padTop,
        paddingBottom: padBottom,
      }}
    >
      {slice}
    </div>
  );
}

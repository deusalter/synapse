import React from 'react';
import { ArrowLeft, Copy, EyeOff, ListMusic, Minus, Rows3, SlidersHorizontal, Square, X } from 'lucide-react';
import type { ThemeId } from '../../../types/synapse';
import { bridge } from '../../../services/bridge';
import { usePlayerStore } from '../../../stores/playerStore';
import { useNavigationStore } from '../../../stores/navigationStore';
import { blurThen, chromeStyle } from './stageShared';
import { isMac } from '../../../services/platform';

export const CAPTION_BTN_W = 44;
/** Floating window buttons sit this far in from the top-right corner. */
const CAPTION_FLOAT_INSET = 14;
const CAPTION_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/**
 * Window buttons (minimize / fullscreen / close). They appear when the pointer nears the top
 * edge, like a normal app's caption. The middle button toggles true fullscreen, so the stage
 * needs no fullscreen control of its own.
 */
export const StageWindowControls: React.FC<{
  shown: boolean;
  /** Sitting inside the visible top bar: no backing of its own. */
  inBar: boolean;
  height: number;
  isOsFullscreen: boolean;
  reduceMotion: boolean;
  onToggleFullscreen: () => void;
  onFocusChange: (focused: boolean) => void;
}> = ({ shown, inBar, height, isOsFullscreen, reduceMotion, onToggleFullscreen, onFocusChange }) => {
  // macOS keeps its native traffic lights over the stage (they also handle fullscreen).
  if (isMac) return null;
  const buttons = [
    {
      label: 'Minimize',
      title: 'Minimize',
      icon: <Minus size={14} strokeWidth={1.75} />,
      run: () => void bridge.windowMinimize(),
    },
    {
      label: isOsFullscreen ? 'Exit fullscreen' : 'Fullscreen',
      title: isOsFullscreen ? 'Exit fullscreen (F11)' : 'Fullscreen (F11)',
      icon: isOsFullscreen ? <Copy size={11} strokeWidth={1.75} /> : <Square size={11} strokeWidth={1.75} />,
      run: onToggleFullscreen,
    },
    { label: 'Close', title: 'Close', icon: <X size={15} strokeWidth={1.75} />, run: () => void bridge.windowClose() },
  ];
  const t = (prop: string, ms = 200) => `${prop} ${ms}ms ${CAPTION_EASE}`;
  return (
    <div
      role="group"
      aria-label="Window"
      data-no-drag="true"
      data-stage-window-controls
      onFocus={() => onFocusChange(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocusChange(false);
      }}
      className="fs-caption"
      style={{
        top: inBar ? 0 : CAPTION_FLOAT_INSET,
        right: inBar ? 0 : CAPTION_FLOAT_INSET,
        height,
        opacity: shown ? 1 : 0,
        transform: `translate3d(0, ${shown || reduceMotion ? 0 : -8}px, 0)`,
        pointerEvents: shown ? 'auto' : 'none',
        transition: reduceMotion
          ? 'none'
          : `${t('opacity', 180)}, ${t('transform')}, ${t('top')}, ${t('right')}, ${t('height')}, ` +
            'background-color 200ms ease, border-color 200ms ease, box-shadow 200ms ease',
      }}
    >
      {buttons.map((b) => (
        <button
          key={b.label}
          type="button"
          className={
            `stage-caption-btn${b.label === 'Close' ? ' stage-caption-btn--close' : ''}` +
            (inBar ? '' : ' stage-caption-btn--float')
          }
          tabIndex={shown ? 0 : -1}
          onClick={blurThen(b.run)}
          aria-label={b.label}
          title={b.title}
          style={{ width: CAPTION_BTN_W }}
        >
          {b.icon}
        </button>
      ))}
    </div>
  );
};

/** Up Next toggle with live count of upcoming tracks */
const StageQueueButton: React.FC = () => {
  const open = useNavigationStore((s) => s.queueDrawerOpen);
  const upNext = usePlayerStore((s) => Math.max(0, s.queue.length - (s.queueIndex + 1)));
  return (
    <button
      type="button"
      onClick={blurThen(() => useNavigationStore.getState().toggleQueueDrawer())}
      className="stage-bar-btn fs-bar-btn fs-bar-queue"
      aria-pressed={open}
      title="Up Next (Q)"
    >
      <ListMusic size={12} />
      <span>Queue</span>
      {upNext > 0 && <span style={{ opacity: 0.6, fontVariantNumeric: 'tabular-nums' }}>{upNext}</span>}
    </button>
  );
};

/** Top bar of the world layouts. Deliberately sparse: back, queue, settings, hide. */
export const StageTopBar: React.FC<{
  theme: ThemeId;
  /** Room kept free on the right for the window buttons. */
  reserveRight: number;
  visible: boolean;
  reduceMotion: boolean;
  controlsOpen: boolean;
  isPortrait?: boolean;
  onExit: () => void;
  onToggleControls: () => void;
  onToggleHud: () => void;
  onToggleCompanion?: () => void;
  onHoverChange: (hovered: boolean) => void;
}> = ({
  theme,
  visible,
  reduceMotion,
  controlsOpen,
  isPortrait = false,
  reserveRight,
  onExit,
  onToggleControls,
  onToggleHud,
  onToggleCompanion,
  onHoverChange,
}) => (
  <header
    aria-hidden={!visible}
    onMouseEnter={() => onHoverChange(true)}
    onMouseLeave={() => onHoverChange(false)}
    className={`fs-bar fs-bar--${theme}`}
    style={{
      // macOS: keep the back button clear of the traffic lights (the inset collapses in fullscreen).
      padding: isMac
        ? `0 ${10 + reserveRight}px 0 max(10px, var(--mac-traffic-inset, 0px))`
        : `0 ${10 + reserveRight}px 0 10px`,
      ...chromeStyle(visible, reduceMotion, -6),
    }}
  >
    <button
      type="button"
      className="stage-bar-btn fs-bar-btn"
      onClick={blurThen(onExit)}
      title="Back to library (Esc)"
      aria-label="Back to library"
      style={{ padding: '0 7px' }}
    >
      <ArrowLeft size={14} />
    </button>

    <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
      {isPortrait && onToggleCompanion && (
        <button
          type="button"
          className="stage-bar-btn fs-bar-btn"
          onClick={blurThen(onToggleCompanion)}
          title="Vertical Companion — Art + Lyrics + Queue (V)"
        >
          <Rows3 size={12} />
          <span>{theme === 'art_flood' || theme === 'nous_os' ? 'Companion' : 'STACK'}</span>
        </button>
      )}
      <StageQueueButton />
      <button
        type="button"
        className="stage-bar-btn fs-bar-btn"
        aria-pressed={controlsOpen}
        onClick={blurThen(onToggleControls)}
        title="Settings (C)"
      >
        <SlidersHorizontal size={12} />
        <span>{theme === 'art_flood' || theme === 'nous_os' ? 'Settings' : 'SETTINGS'}</span>
      </button>
      <button
        type="button"
        className="stage-bar-btn fs-bar-btn"
        onClick={blurThen(onToggleHud)}
        title="Hide controls (H). Lyrics stay visible."
      >
        <EyeOff size={12} />
        <span>Hide</span>
      </button>
    </div>
  </header>
);

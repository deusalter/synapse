import React, { useRef } from 'react';
import { useThemeStore } from '../../../stores/themeStore';
import { ArtworkPlate } from '../../visual/ArtworkPlate';
import { formatSeekTime } from '../../chrome/SeekAssist';
import { REDUCED_FADE_MS, SETTLE_T, STAGE_EASE, useStageTime, type StageTrack } from './stageShared';

type Track = NonNullable<StageTrack>;

const RAPID_SWAP_MS = 900;

const clampRound = (min: number, max: number, v: number) => Math.round(Math.min(max, Math.max(min, v)));

const ProgressBar: React.FC<{ height: number; rail: string; fill: string }> = ({ height, rail, fill }) => {
  const { progressPct } = useStageTime();
  return (
    <div className="fs-monet-progress" style={{ height, background: rail }}>
      <div
        style={{
          width: '100%',
          height: '100%',
          background: fill,
          transformOrigin: '0 50%',
          transform: `scaleX(${Math.max(0, Math.min(1, progressPct / 100))})`,
        }}
      />
    </div>
  );
};

/**
 * Elapsed time and track length, so the length is readable with the controls away. `split`
 * puts them at the two ends of the cover's progress bar; otherwise they read as one line.
 */
const MonetClock: React.FC<{ split?: boolean; fontSize: number; marginTop?: number }> = ({
  split = false,
  fontSize,
  marginTop,
}) => {
  const { displayPositionMs, effectiveDurationMs } = useStageTime();
  if (effectiveDurationMs <= 0) return null;
  const pos = formatSeekTime(displayPositionMs);
  const dur = formatSeekTime(effectiveDurationMs);
  return (
    <div
      className={`fs-monet-clock font-mono${split ? ' fs-monet-clock--split' : ''}`}
      style={{ fontSize, marginTop }}
      aria-label={`${pos} of ${dur}`}
    >
      {split ? (
        <>
          <span>{pos}</span>
          <span>{dur}</span>
        </>
      ) : (
        `${pos} / ${dur}`
      )}
    </div>
  );
};

const MonetCover: React.FC<{ track: Track; size: number; className: string; progressH: number }> = ({
  track,
  size,
  className,
  progressH,
}) => {
  const artworkMode = useThemeStore((s) => s.artworkMode);
  const compact = progressH === 2;
  return (
    <div className={`fs-monet-cover ${className}`} style={{ width: size, height: size }}>
      <ArtworkPlate url={track.artworkUrl} alt={track.albumTitle || track.title} size={size} mode={artworkMode} />
      <ProgressBar
        height={progressH}
        rail={compact ? 'rgba(255, 255, 255, 0.18)' : 'rgba(255, 255, 255, 0.14)'}
        fill={compact ? '#FF4D2A' : 'var(--accent-primary, #FF4D2A)'}
      />
    </div>
  );
};

/** Title / italic artist / uppercase album, scaled from `size` by the given factors. */
const MonetText: React.FC<{
  track: Track;
  albumMeta: string;
  size: number;
  title: [min: number, max: number, factor: number, lineHeight: number];
  artistFactor: number;
  metaFactor: number;
  gap: number;
}> = ({ track, albumMeta, size, title, artistFactor, metaFactor, gap }) => (
  <>
    <h1
      className="fs-monet-title"
      style={{ fontSize: clampRound(title[0], title[1], size * title[2]), lineHeight: title[3] }}
    >
      {track.title}
    </h1>
    <div className="fs-monet-artist fs-ellip" style={{ fontSize: clampRound(17, 28, size * artistFactor) }}>
      {track.artistName}
    </div>
    {albumMeta && (
      <div
        className="fs-monet-meta font-mono fs-ellip"
        style={{ fontSize: clampRound(10, 13, size * metaFactor), marginTop: Math.round(size * gap) }}
      >
        {albumMeta}
      </div>
    )}
  </>
);

/**
 * Song identity (Folia / Monet inspired) shown whenever the controls are out of sight, so the
 * playing song is always named: a top banner on narrow or portrait screens, the left column of
 * the hidden-HUD spread beside lyrics, or a corner plate when there are no lyrics.
 */
export const MonetIdentityOverlay: React.FC<{
  currentTrack: Track;
  hasLyrics: boolean;
  compact: boolean;
  portrait?: boolean;
  portraitMetrics?: { heroTop: number; heroCover: number; posterCover: number };
  reduceMotion: boolean;
  spread: { inset: number; identityW: number; cornerInset: number; cornerCover: number };
}> = ({ currentTrack: track, hasLyrics, compact, portrait = false, portraitMetrics, reduceMotion, spread }) => {
  const albumMeta = [track.albumTitle || null, track.releaseYear ? String(track.releaseYear) : null]
    .filter(Boolean)
    .join(' · ');

  // The first track shown enters as part of the settle choreography (in step with the lyrics
  // glide); later track changes while settled just swap in quickly.
  const entryTrackIdRef = useRef(track.id);
  const choreographed = track.id === entryTrackIdRef.current;
  // Skipping through songs: each swap restarting a fade from nothing reads as blinking, so a
  // swap that lands on the heels of the last one just changes the text and cover in place.
  const swapRef = useRef({ id: track.id, at: 0, rapid: false });
  if (swapRef.current.id !== track.id) {
    const now = performance.now();
    swapRef.current = { id: track.id, at: now, rapid: now - swapRef.current.at < RAPID_SWAP_MS };
  }
  const animation = swapRef.current.rapid
    ? 'none'
    : reduceMotion
    ? `synapse-veil-in ${REDUCED_FADE_MS}ms linear both`
    : !choreographed
      ? `synapse-monet-settle 220ms ${STAGE_EASE} both`
      : `${hasLyrics && !compact && !portrait ? 'synapse-monet-glide-in' : 'synapse-monet-rise-in'} ${SETTLE_T.identityMs}ms ` +
        `${STAGE_EASE} ${SETTLE_T.identityDelayMs}ms both`;

  if (portrait && hasLyrics) {
    // True vertical monitor: Concert Poster / Listening Altar — centered hero sleeve in the
    // upper zone with editorial typography directly beneath, clear of the lower lyric reading window.
    const size = portraitMetrics?.heroCover ?? 280;
    const top = portraitMetrics?.heroTop ?? 48;
    return (
      <div aria-label="Now Playing" className="fs-monet fs-monet--portrait-hero" style={{ top }}>
        <div
          key={track.id}
          className="synapse-monet-plate fs-monet-portrait-card"
          style={{ animation }}
        >
          <div style={{ width: size }}>
            <MonetCover track={track} size={size} className="fs-monet-cover--side" progressH={3} />
            <MonetClock split fontSize={11} marginTop={7} />
          </div>
          <div className="fs-monet-portrait-text">
            <h1
              className="fs-monet-title fs-monet-portrait-title"
              style={{ fontSize: clampRound(22, 36, size * 0.105), lineHeight: 1.08 }}
            >
              {track.title}
            </h1>
            <div
              className="fs-monet-artist fs-ellip"
              style={{ fontSize: clampRound(16, 23, size * 0.068) }}
            >
              {track.artistName}
            </div>
            {albumMeta && (
              <div className="fs-monet-meta font-mono fs-ellip" style={{ fontSize: 10.5, marginTop: 2 }}>
                {albumMeta}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (portrait && !hasLyrics) {
    // Vertical monitor without lyrics: full-bleed gallery poster centerpiece.
    const size = portraitMetrics?.posterCover ?? 380;
    return (
      <div aria-label="Now Playing" className="fs-monet fs-monet--portrait-poster">
        <div
          aria-hidden="true"
          className="fs-monet-poster-pool"
        />
        <div
          key={track.id}
          className="synapse-monet-plate fs-monet-portrait-card fs-monet-portrait-card--poster"
          style={{ animation }}
        >
          <div style={{ width: size }}>
            <MonetCover track={track} size={size} className="fs-monet-cover--side" progressH={3} />
            <MonetClock split fontSize={11.5} marginTop={10} />
          </div>
          <div className="fs-monet-portrait-text" style={{ maxWidth: Math.min(size + 140, 620) }}>
            <h1
              className="fs-monet-title fs-monet-portrait-title"
              style={{ fontSize: clampRound(28, 48, size * 0.1), lineHeight: 1.06 }}
            >
              {track.title}
            </h1>
            <div
              className="fs-monet-artist fs-ellip"
              style={{ fontSize: clampRound(19, 28, size * 0.062) }}
            >
              {track.artistName}
            </div>
            {albumMeta && (
              <div className="fs-monet-meta font-mono fs-ellip" style={{ fontSize: 11.5, marginTop: 6 }}>
                {albumMeta}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (hasLyrics && compact) {
    // Narrow landscape window: a compact top banner, clear of the lyrics below.
    return (
      <div aria-label="Now Playing" className="fs-monet fs-monet--banner">
        <div key={track.id} className="synapse-monet-plate fs-monet-banner" style={{ animation }}>
          <MonetCover track={track} size={72} className="fs-monet-cover--banner" progressH={2} />
          <div className="fs-monet-banner-text">
            <div className="fs-monet-banner-artist fs-ellip">{track.artistName}</div>
            <h1 className="fs-monet-banner-title fs-ellip">{track.title}</h1>
            {albumMeta && <div className="fs-monet-banner-meta font-mono fs-ellip">{albumMeta}</div>}
          </div>
          <MonetClock fontSize={11} />
        </div>
      </div>
    );
  }

  if (hasLyrics) {
    // Left column of the hidden-HUD spread: cover + title stack, sized with the screen and
    // vertically centred beside the lyrics (see sideSpread in FullscreenStage).
    const size = spread.identityW;
    return (
      <div aria-label="Now Playing" className="fs-monet fs-monet--side" style={{ left: spread.inset, width: size }}>
        <div
          key={track.id}
          className="synapse-monet-plate"
          style={{ display: 'flex', flexDirection: 'column', gap: Math.round(size * 0.085), animation }}
        >
          <div>
            <MonetCover track={track} size={size} className="fs-monet-cover--side" progressH={3} />
            <MonetClock split fontSize={clampRound(10, 13, size * 0.03)} marginTop={8} />
          </div>
          <div className="fs-monet-stack" style={{ gap: Math.round(size * 0.02) }}>
            <MonetText
              track={track}
              albumMeta={albumMeta}
              size={size}
              title={[24, 44, 0.1, 1.08]}
              artistFactor={0.064}
              metaFactor={0.03}
              gap={0.02}
            />
          </div>
        </div>
      </div>
    );
  }

  // Instrumental / no-lyrics: a corner plate that scales with the screen and leaves the
  // canvas to the shader. A soft shadow pool keeps it legible over bright art.
  const cover = spread.cornerCover;
  const inset = spread.cornerInset;
  return (
    <div
      aria-label="Now Playing"
      className="fs-monet"
      style={{ left: inset, bottom: inset, maxWidth: `min(${cover * 4.2}px, calc(100vw - ${inset * 2}px))` }}
    >
      <div
        aria-hidden="true"
        className="fs-monet-pool"
        style={{
          left: -inset * 2,
          bottom: -inset * 2,
          width: `calc(100% + ${inset * 5}px)`,
          height: `calc(100% + ${inset * 4}px)`,
        }}
      />
      <div
        key={track.id}
        className="synapse-monet-plate"
        style={{ display: 'flex', alignItems: 'flex-end', gap: Math.round(cover * 0.16), animation }}
      >
        <MonetCover track={track} size={cover} className="fs-monet-cover--corner" progressH={3} />
        <div className="fs-monet-stack" style={{ gap: Math.round(cover * 0.03), minWidth: 0, paddingBottom: 2 }}>
          <MonetText
            track={track}
            albumMeta={albumMeta}
            size={cover}
            title={[26, 52, 0.2, 1.06]}
            artistFactor={0.12}
            metaFactor={0.055}
            gap={0.03}
          />
          <MonetClock fontSize={clampRound(10, 13, cover * 0.055)} marginTop={Math.round(cover * 0.03)} />
        </div>
      </div>
    </div>
  );
};

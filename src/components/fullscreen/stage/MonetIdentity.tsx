import React, { useRef } from 'react';
import { useThemeStore } from '../../../stores/themeStore';
import { ArtworkPlate } from '../../visual/ArtworkPlate';
import { REDUCED_FADE_MS, SETTLE_T, STAGE_EASE, useStageTime, type StageTrack } from './stageShared';

type Track = NonNullable<StageTrack>;

const clampRound = (min: number, max: number, v: number) => Math.round(Math.min(max, Math.max(min, v)));

const ProgressBar: React.FC<{ height: number; rail: string; fill: string }> = ({ height, rail, fill }) => {
  const { progressPct } = useStageTime();
  return (
    <div className="fs-monet-progress" style={{ height, background: rail }}>
      <div style={{ width: `${progressPct}%`, height: '100%', background: fill }} />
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
  reduceMotion: boolean;
  spread: { inset: number; identityW: number; cornerInset: number; cornerCover: number };
}> = ({ currentTrack: track, hasLyrics, compact, reduceMotion, spread }) => {
  const albumMeta = [track.albumTitle || null, track.releaseYear ? String(track.releaseYear) : null]
    .filter(Boolean)
    .join(' · ');

  // The first track shown enters as part of the settle choreography (in step with the lyrics
  // glide); later track changes while settled just swap in quickly.
  const entryTrackIdRef = useRef(track.id);
  const choreographed = track.id === entryTrackIdRef.current;
  const animation = reduceMotion
    ? `synapse-veil-in ${REDUCED_FADE_MS}ms linear both`
    : !choreographed
      ? `synapse-monet-settle 220ms ${STAGE_EASE} both`
      : `${hasLyrics && !compact ? 'synapse-monet-glide-in' : 'synapse-monet-rise-in'} ${SETTLE_T.identityMs}ms ` +
        `${STAGE_EASE} ${SETTLE_T.identityDelayMs}ms both`;

  if (hasLyrics && compact) {
    // Narrow window / vertical monitor: a top banner, clear of the lyrics below.
    return (
      <div aria-label="Now Playing" className="fs-monet fs-monet--banner">
        <div key={track.id} className="synapse-monet-plate fs-monet-banner" style={{ animation }}>
          <MonetCover track={track} size={72} className="fs-monet-cover--banner" progressH={2} />
          <div className="fs-monet-banner-text">
            <div className="fs-monet-banner-artist fs-ellip">{track.artistName}</div>
            <h1 className="fs-monet-banner-title fs-ellip">{track.title}</h1>
            {albumMeta && <div className="fs-monet-banner-meta font-mono fs-ellip">{albumMeta}</div>}
          </div>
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
          <MonetCover track={track} size={size} className="fs-monet-cover--side" progressH={3} />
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
        </div>
      </div>
    </div>
  );
};

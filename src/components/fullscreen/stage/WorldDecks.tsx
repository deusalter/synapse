import React from 'react';
import { Heart, Pause, Play, Repeat, Repeat1, Shuffle, SkipBack, SkipForward } from 'lucide-react';
import type { ThemeId } from '../../../types/synapse';
import { usePlayerStore } from '../../../stores/playerStore';
import { useThemeStore } from '../../../stores/themeStore';
import { ArtworkPlate } from '../../visual/ArtworkPlate';
import { AddToPlaylistButton } from '../../views/_shared';
import { PixelSpectrumCanvas, type SpectrumTheme } from './PixelSpectrum';
import { StageScrubber } from './Scrubbers';
import { SteppedVolumeControl } from './Volume';
import {
  blurThen,
  chromeStyle,
  LiveTelemetry,
  player,
  StageTime,
  STUDIO_INSPECTOR_CLEARANCE,
  useIsFavorite,
  type EngineRef,
  type StageWorld,
} from './stageShared';

/*
 * One transport deck per world, built from shared parts. Each world's look lives in stage.css
 * under .fs-deck--<world>; the tables below hold what differs in content rather than paint.
 */

export interface DeckProps {
  visible: boolean;
  reduceMotion: boolean;
  controlsOpen: boolean;
  frameRef: React.MutableRefObject<Float32Array | null>;
  engineRef: EngineRef;
  onHoverChange: (hovered: boolean) => void;
}

/** Title / artist shown when nothing is loaded. */
const EMPTY_TRACK: Record<ThemeId, [string, string]> = {
  nous_os: ['No Track Loaded', '—'],
  art_flood: ['Silent Stage', '—'],
  tdr_y2k: ['NO SIGNAL', '---'],
  te_deck: ['NO TRACK', '—'],
  acid_riso: ['NO TRACK', '—'],
  prismatic: ['No Track', '—'],
};

/** Kept as constants so the memoised AddToPlaylistButton doesn't re-render with the deck. */
const ADD_BUTTON_STYLE: Record<ThemeId, React.CSSProperties> = {
  nous_os: { width: 22, height: 22, color: 'rgba(244, 241, 234, 0.62)' },
  art_flood: { width: 26, height: 26, color: 'rgba(250, 245, 236, 0.72)' },
  tdr_y2k: { width: 22, height: 22, color: 'rgba(0, 229, 255, 0.72)' },
  te_deck: { width: 22, height: 22, color: '#A8A59B' },
  acid_riso: { width: 22, height: 22, color: 'rgba(247, 244, 236, 0.72)' },
  prismatic: { width: 22, height: 22, color: 'rgba(250, 247, 255, 0.68)' },
};

/**
 * Transport keys: text keycaps or icons ([shuffle/repeat, prev/next, play] sizes), and how the
 * world labels them: `title` tooltips (with key hints when `detailed`), aria labels, or nothing.
 */
type TransportSpec = { text?: string[]; icons?: number[]; tips: 'detailed' | 'plain' | 'aria' | 'none' };
const TRANSPORT: Record<ThemeId, TransportSpec> = {
  nous_os: { text: ['SHF', 'PREV', 'NEXT', 'RPT', 'RPT1'], tips: 'detailed' },
  tdr_y2k: { text: ['SHF', 'PRV', 'NXT', 'RPT', 'RP1'], tips: 'none' },
  te_deck: { icons: [12, 13, 14], tips: 'detailed' },
  acid_riso: { icons: [12, 13, 14], tips: 'plain' },
  prismatic: { icons: [12, 13, 14], tips: 'plain' },
  art_flood: { icons: [13, 14, 14], tips: 'aria' },
};

export const DeckShell: React.FC<{
  world: StageWorld;
  label?: string;
  visible: boolean;
  reduceMotion: boolean;
  onHoverChange: (hovered: boolean) => void;
  x?: string;
  children: React.ReactNode;
}> = ({ world, label, visible, reduceMotion, onHoverChange, x, children }) => (
  <section
    aria-label={label}
    aria-hidden={!visible}
    onMouseEnter={() => onHoverChange(true)}
    onMouseLeave={() => onHoverChange(false)}
    className={`fs-deck fs-deck--${world}`}
    style={chromeStyle(visible, reduceMotion, 6, x)}
  >
    {children}
  </section>
);

export const DeckArt: React.FC<{ size: number }> = ({ size }) => {
  const track = usePlayerStore((s) => s.currentTrack);
  const artworkMode = useThemeStore((s) => s.artworkMode);
  return (
    <div className="fs-deck-art" style={{ width: size, height: size }}>
      <ArtworkPlate
        url={track?.artworkUrl}
        alt={track?.albumTitle || track?.title || 'Now Playing'}
        size={size}
        mode={artworkMode}
      />
    </div>
  );
};

const TrackText: React.FC<{ world: ThemeId }> = ({ world }) => {
  const track = usePlayerStore((s) => s.currentTrack);
  const [noTitle, noArtist] = EMPTY_TRACK[world];
  return (
    <div className="fs-deck-text">
      <div className="fs-deck-title fs-ellip">{track?.title || noTitle}</div>
      <div className="fs-deck-artist fs-ellip">
        {track?.artistName || noArtist}
        {world === 'art_flood' && track?.albumTitle ? ` · ${track.albumTitle}` : ''}
      </div>
    </div>
  );
};

/** Favorite + add-to-playlist. Bare (no wrapper) where they sit in the transport row. */
const FavActions: React.FC<{ world: ThemeId; bare?: boolean }> = ({ world, bare = false }) => {
  const track = usePlayerStore((s) => s.currentTrack);
  const isFavorite = useIsFavorite();
  const nous = world === 'nous_os';
  const buttons = (
    <>
      <button
        type="button"
        className="fs-heart"
        data-on={isFavorite || undefined}
        disabled={!track}
        onClick={blurThen(player.toggleFavorite)}
        aria-label={nous ? (isFavorite ? 'Remove favorite' : 'Favorite track') : 'Favorite'}
      >
        <Heart size={nous || world === 'tdr_y2k' ? 12 : 13} fill={isFavorite ? 'currentColor' : 'none'} />
      </button>
      {track && (
        <AddToPlaylistButton
          track={track}
          compact
          placement="up"
          align={bare ? 'right' : 'left'}
          buttonClassName=""
          buttonStyle={ADD_BUTTON_STYLE[world]}
        />
      )}
    </>
  );
  return bare ? buttons : <div className="fs-fav-group">{buttons}</div>;
};

const TransportKeys: React.FC<{ world: ThemeId; children?: React.ReactNode }> = ({ world, children }) => {
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const shuffle = usePlayerStore((s) => s.shuffle);
  const repeatMode = usePlayerStore((s) => s.repeatMode);
  const { text, icons = [], tips } = TRANSPORT[world];
  const [sideIcon, skipIcon, playIcon] = icons;
  const play = isPlaying ? 'Pause' : 'Play';
  const names = ['Shuffle', 'Previous', play, 'Next', 'Repeat'];
  const detailed = ['Shuffle', 'Previous', `${play} (Space)`, 'Next', `Repeat: ${repeatMode}`];
  const PlayIcon = isPlaying ? Pause : Play;
  const RepeatIcon = repeatMode === 'one' ? Repeat1 : Repeat;
  const keys: { run: () => void; on?: boolean; primary?: boolean; face: React.ReactNode }[] = [
    { run: player.toggleShuffle, on: shuffle, face: text ? text[0] : <Shuffle size={sideIcon} /> },
    { run: player.prev, face: text ? text[1] : <SkipBack size={skipIcon} /> },
    { run: player.togglePlayPause, primary: true, face: text ? play.toUpperCase() : <PlayIcon size={playIcon} /> },
    { run: player.next, face: text ? text[2] : <SkipForward size={skipIcon} /> },
    {
      run: player.cycleRepeat,
      on: repeatMode !== 'off',
      face: text ? text[repeatMode === 'one' ? 4 : 3] : <RepeatIcon size={sideIcon} />,
    },
  ];
  return (
    <div className="fs-keys">
      {keys.map((k, i) => (
        <button
          key={i}
          type="button"
          className={`fs-key${k.primary ? ' fs-key--primary' : ''}`}
          aria-pressed={k.on}
          onClick={blurThen(k.run)}
          title={tips === 'detailed' ? detailed[i] : tips === 'plain' ? names[i] : undefined}
          aria-label={tips === 'aria' ? names[i] : undefined}
        >
          {k.face}
        </button>
      ))}
      {children}
    </div>
  );
};

const Spectrum: React.FC<{ theme: SpectrumTheme; width: number; height: number } & DeckProps> = ({
  theme,
  width,
  height,
  frameRef,
  visible,
}) => (
  <div className="fs-spectrum">
    <PixelSpectrumCanvas theme={theme} frameRef={frameRef} width={width} height={height} active={visible} />
  </div>
);

/** nous_os (bevelled OS window) and tdr_y2k (chamfered telemetry module), bottom-left. */
const WindowDeck: React.FC<DeckProps & { world: 'nous_os' | 'tdr_y2k' }> = ({ world, ...p }) => {
  const nous = world === 'nous_os';
  return (
    <DeckShell world={world} label="Now Playing" {...p}>
      {/* Separate from the section so upward popovers are never clipped by the chamfer */}
      {!nous && <div aria-hidden="true" className="fs-win-chamfer" />}
      <div className="fs-win-header">
        {nous ? (
          <>
            <div className="fs-win-tab">
              <span className="fs-win-led" />
              <span className="fs-win-title">NOW PLAYING // STAGE</span>
            </div>
            <LiveTelemetry
              engineRef={p.engineRef}
              active={p.visible}
              render={(t) => (
                <div className="fs-win-tab fs-win-stats">
                  <span>{t.fps}fps</span>
                  <span>·</span>
                  <span>{t.bpm > 0 ? `${Math.round(t.bpm)}bpm` : '--'}</span>
                </div>
              )}
            />
          </>
        ) : (
          <>
            <span style={{ color: '#CCFF00' }}>SYN // DECK-01</span>
            <LiveTelemetry
              engineRef={p.engineRef}
              active={p.visible}
              render={(t) => (
                <span className="fs-num" style={{ color: '#00E5FF' }}>
                  {t.bpm > 0 ? `${Math.round(t.bpm)} BPM` : 'SYNC'} · {t.fps}HZ
                </span>
              )}
            />
          </>
        )}
      </div>

      <div className="fs-win-body">
        <div className="fs-win-row">
          <DeckArt size={nous ? 68 : 64} />
          <div className="fs-win-meta">
            <div className="fs-win-titlerow">
              <TrackText world={world} />
              <FavActions world={world} />
            </div>
            <Spectrum theme={world} width={nous ? 308 : 318} height={nous ? 24 : 22} {...p} />
          </div>
        </div>
        <div className="fs-win-scrub">
          <span className="fs-time fs-time--pos">
            <StageTime part="pos" />
          </span>
          <div style={{ flex: 1 }}>
            <StageScrubber look={world} />
          </div>
          <span className="fs-time fs-time--dur">
            <StageTime part="dur" />
          </span>
        </div>
        <div className="fs-win-keys">
          <TransportKeys world={world} />
          <SteppedVolumeControl world={world} />
        </div>
      </div>
    </DeckShell>
  );
};

const SCREWS: React.CSSProperties[] = [
  { top: 5, left: 5 },
  { top: 5, right: 5 },
  { bottom: 5, left: 5 },
  { bottom: 5, right: 5 },
];

/** te_deck: a machined graphite deck with a recessed OLED readout, centred at the bottom. */
const HardwareDeck: React.FC<DeckProps> = (p) => (
  <DeckShell world="te_deck" label="Hardware Deck" x="-50%" {...p}>
    {SCREWS.map((pos, i) => (
      <span key={i} aria-hidden="true" className="fs-te-screw" style={pos} />
    ))}
    <div className="fs-deck-track">
      <DeckArt size={54} />
      <TrackText world="te_deck" />
      <FavActions world="te_deck" />
    </div>
    <div className="fs-te-oled">
      <div className="fs-te-readout">
        <span className="fs-time fs-time--pos">
          <StageTime part="pos" />
        </span>
        <div style={{ width: 140 }}>
          <PixelSpectrumCanvas theme="te_deck" frameRef={p.frameRef} width={140} height={16} active={p.visible} />
        </div>
        <span className="fs-time fs-time--dur">
          <LiveTelemetry
            engineRef={p.engineRef}
            active={p.visible}
            render={(t) => (t.bpm > 0 ? `${Math.round(t.bpm)}BPM · ` : '')}
          />
          <StageTime part="dur" />
        </span>
      </div>
      <StageScrubber look="te_deck" />
    </div>
    <div className="fs-deck-right">
      <TransportKeys world="te_deck" />
      <SteppedVolumeControl world="te_deck" />
    </div>
  </DeckShell>
);

/** acid_riso and prismatic: a full-width bottom strip under a full-width progress track. */
const StripDeck: React.FC<DeckProps & { world: 'acid_riso' | 'prismatic' }> = ({ world, ...p }) => (
  <DeckShell world={world} label="Now Playing" {...p}>
    <StageScrubber look={world} />
    <div className="fs-strip-grid">
      <div className="fs-deck-track">
        <DeckArt size={48} />
        <TrackText world={world} />
        <FavActions world={world} />
      </div>
      <div className="fs-strip-center">
        <span className="fs-time fs-time--pos">
          <StageTime part="pos" />
        </span>
        <TransportKeys world={world} />
        <span className="fs-time fs-time--dur">
          <StageTime part="dur" />
        </span>
      </div>
      <div className="fs-deck-right">
        <Spectrum theme={world} width={116} height={22} {...p} />
        <SteppedVolumeControl world={world} />
      </div>
    </div>
  </DeckShell>
);

/** art_flood: minimal cover and editorial type over a gradient, hairline progress at the very bottom. */
const ArtFloodDeck: React.FC<DeckProps> = (p) => (
  <DeckShell world="art_flood" {...p}>
    <div
      className="fs-artflood-row"
      style={{
        padding: `14px ${p.controlsOpen ? STUDIO_INSPECTOR_CLEARANCE + 24 : 26}px 12px 26px`,
        transition: p.reduceMotion ? 'none' : 'padding-right 200ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      <div className="fs-deck-track">
        <DeckArt size={54} />
        <TrackText world="art_flood" />
      </div>
      <div className="fs-deck-right">
        <span className="fs-time">
          <StageTime part="both" />
        </span>
        <TransportKeys world="art_flood">
          <FavActions world="art_flood" bare />
        </TransportKeys>
        <SteppedVolumeControl world="art_flood" />
      </div>
    </div>
    <StageScrubber look="hairline" />
  </DeckShell>
);

export const WorldDeck: React.FC<DeckProps & { theme: ThemeId }> = ({ theme, ...p }) => {
  switch (theme) {
    case 'nous_os':
    case 'tdr_y2k':
      return <WindowDeck world={theme} {...p} />;
    case 'te_deck':
      return <HardwareDeck {...p} />;
    case 'acid_riso':
    case 'prismatic':
      return <StripDeck world={theme} {...p} />;
    case 'art_flood':
      return <ArtFloodDeck {...p} />;
  }
};

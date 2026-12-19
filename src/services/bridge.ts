import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';
import { withWindowVeil } from './windowVeil';
import type {
  AlbumDetail,
  AlbumSummary,
  AppSettings,
  ArtistDetail,
  ArtistSummary,
  AudioCaptureMode,
  DetectedMusicFolder,
  DiscoverPayload,
  HistoryEntry,
  LastfmAuthInit,
  LastfmConnectStatus,
  LocalImportReport,
  LyricsDocument,
  NeteaseQrInit,
  NeteaseQrPoll,
  PlaybackPath,
  PlaybackSnapshot,
  Playlist,
  ProviderStatus,
  RepeatMode,
  ShuffleMode,
  ScanReport,
  SearchResults,
  SpotifyDiagnosticCheck,
  SpotifyDiagnosticId,
  SpotifyHomeItem,
  SpotifyHomePayload,
  SpotifySyncReport,
  Track,
  SaveAlbumOutcome,
} from '../types/synapse';
import * as Q from './queueEngine';

export interface ScanProgressEvent {
  scanned: number;
  total: number;
  currentFile: string;
}

export interface ToastEvent {
  level: 'info' | 'warn' | 'error' | 'success';
  message: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  theme: 'art_flood',
  sensoryLevel: 'standard',
  artworkMode: 'raw',
  visualizerFamily: 'synaptic_fluid',
  visualizerPalette: 'infrared_signal',
  pixelScale: 2,
  ditherMode: 'bayer8',
  motionIntensity: 1.0,
  visualDensity: 1.0,
  chromaticOffset: 0.65,
  audioCaptureMode: 'auto',
  discordRpcEnabled: true,
  lastfmEnabled: false,
  showTranslations: false,
  showRomanization: false,
  autoOpenVisualizer: true,
  spotifyWebApiClientId: null,
  lastfmApiKey: null,
  lastfmApiSecret: null,
  discordClientId: null,
  volume: 0.78,
  albumBackdrop: 'subtle',
  albumBackdropIntensity: 0.6,
  customPalettes: {},
  customFonts: {},
  playbackPreference: 'auto',
};

// ============================================================================
// PROCEDURAL EXPERIMENTAL SLEEVE ARTWORK (Warp / Nous / Risograph SVG Data URIs)
// ============================================================================

function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.trim())}`;
}

function makeSleeveSvg(opts: {
  bg: string;
  inkA: string;
  inkB: string;
  inkC: string;
  code: string;
  motif: 'grid' | 'rings' | 'strata' | 'prism' | 'botanical' | 'orbit' | 'glyph' | 'halftone';
  titleTag: string;
}): string {
  const { bg, inkA, inkB, inkC, code, motif, titleTag } = opts;
  let body = '';

  if (motif === 'grid') {
    body = `
      <rect x="24" y="24" width="352" height="352" fill="none" stroke="${inkC}" stroke-width="2"/>
      <g stroke="${inkA}" stroke-width="2.5" opacity="0.92">
        <line x1="24" y1="96" x2="376" y2="96"/>
        <line x1="24" y1="168" x2="376" y2="168"/>
        <line x1="24" y1="240" x2="376" y2="240"/>
        <line x1="24" y1="312" x2="376" y2="312"/>
        <line x1="112" y1="24" x2="112" y2="376"/>
        <line x1="200" y1="24" x2="200" y2="376"/>
        <line x1="288" y1="24" x2="288" y2="376"/>
      </g>
      <rect x="112" y="96" width="176" height="144" fill="${inkA}" opacity="0.88"/>
      <rect x="148" y="132" width="140" height="144" fill="${inkB}" opacity="0.82"/>
      <polygon points="112,240 200,96 288,240" fill="${bg}" opacity="0.88"/>
      <circle cx="200" cy="192" r="34" fill="${inkC}"/>
      <circle cx="200" cy="192" r="14" fill="${inkA}"/>
    `;
  } else if (motif === 'rings') {
    body = `
      <rect x="20" y="20" width="360" height="360" fill="${bg}" stroke="${inkC}" stroke-width="1.5"/>
      <circle cx="200" cy="200" r="150" fill="none" stroke="${inkA}" stroke-width="26"/>
      <circle cx="200" cy="200" r="108" fill="none" stroke="${inkB}" stroke-width="18"/>
      <circle cx="212" cy="192" r="70" fill="${inkA}" opacity="0.9"/>
      <circle cx="188" cy="212" r="46" fill="${inkC}" opacity="0.92"/>
      <line x1="20" y1="200" x2="380" y2="200" stroke="${bg}" stroke-width="5"/>
      <line x1="200" y1="20" x2="200" y2="380" stroke="${bg}" stroke-width="5"/>
    `;
  } else if (motif === 'strata') {
    body = `
      <rect x="0" y="0" width="400" height="185" fill="${inkA}"/>
      <rect x="0" y="185" width="400" height="90" fill="${inkB}"/>
      <rect x="0" y="275" width="400" height="125" fill="${bg}"/>
      <polygon points="40,340 200,62 360,340" fill="${inkC}" opacity="0.92"/>
      <polygon points="100,340 200,148 300,340" fill="${inkA}" opacity="0.9"/>
      <polygon points="154,340 200,235 246,340" fill="${bg}"/>
      <rect x="30" y="30" width="340" height="340" fill="none" stroke="${bg}" stroke-width="4"/>
    `;
  } else if (motif === 'prism') {
    body = `
      <rect x="28" y="28" width="344" height="344" fill="${inkC}" opacity="0.16"/>
      <polygon points="48,340 198,48 348,340" fill="${inkA}"/>
      <polygon points="88,352 224,78 358,352" fill="${inkB}" opacity="0.76"/>
      <rect x="74" y="168" width="252" height="58" fill="${inkC}"/>
      <rect x="74" y="192" width="252" height="12" fill="${bg}"/>
      <circle cx="200" cy="112" r="24" fill="${inkC}"/>
    `;
  } else if (motif === 'botanical') {
    body = `
      <circle cx="150" cy="180" r="118" fill="${inkA}"/>
      <circle cx="255" cy="215" r="102" fill="${inkB}" opacity="0.88"/>
      <circle cx="200" cy="135" r="64" fill="${inkC}" opacity="0.9"/>
      <rect x="36" y="280" width="328" height="72" fill="${bg}" stroke="${inkC}" stroke-width="2"/>
      <path d="M56 316 Q130 288 200 316 T344 316" fill="none" stroke="${inkB}" stroke-width="6"/>
      <path d="M56 332 Q130 304 200 332 T344 332" fill="none" stroke="${inkA}" stroke-width="4"/>
    `;
  } else if (motif === 'orbit') {
    body = `
      <ellipse cx="200" cy="200" rx="164" ry="72" transform="rotate(-28 200 200)" fill="none" stroke="${inkA}" stroke-width="18"/>
      <ellipse cx="200" cy="200" rx="164" ry="72" transform="rotate(28 200 200)" fill="none" stroke="${inkB}" stroke-width="14"/>
      <circle cx="200" cy="200" r="68" fill="${inkC}"/>
      <circle cx="222" cy="186" r="42" fill="${inkA}"/>
      <circle cx="176" cy="218" r="24" fill="${inkB}"/>
      <rect x="24" y="24" width="352" height="352" fill="none" stroke="${inkC}" stroke-width="2" stroke-dasharray="8 6"/>
    `;
  } else if (motif === 'glyph') {
    body = `
      <rect x="24" y="24" width="352" height="352" fill="${bg}" stroke="${inkC}" stroke-width="3"/>
      <circle cx="200" cy="200" r="132" fill="none" stroke="${inkC}" stroke-width="22"/>
      <path d="M126 276 L200 108 L274 276" fill="none" stroke="${inkA}" stroke-width="24" stroke-linecap="square"/>
      <line x1="150" y1="224" x2="250" y2="224" stroke="${inkB}" stroke-width="20"/>
      <rect x="184" y="248" width="32" height="32" fill="${inkA}"/>
    `;
  } else {
    body = `
      <rect x="28" y="28" width="166" height="344" fill="${inkA}"/>
      <rect x="194" y="28" width="178" height="172" fill="${inkB}"/>
      <rect x="194" y="200" width="178" height="172" fill="${inkC}"/>
      <circle cx="194" cy="200" r="92" fill="${bg}"/>
      <circle cx="194" cy="200" r="56" fill="${inkA}"/>
      <circle cx="204" cy="192" r="28" fill="${inkB}"/>
    `;
  }

  return svgToDataUri(`
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
      <rect width="400" height="400" fill="${bg}"/>
      ${body}
      <rect x="24" y="24" width="124" height="24" fill="${bg}" opacity="0.92"/>
      <text x="32" y="40" font-family="monospace" font-size="13" font-weight="700" fill="${inkC}">${code}</text>
      <rect x="24" y="352" width="352" height="24" fill="${bg}" opacity="0.92"/>
      <text x="32" y="368" font-family="monospace" font-size="12" font-weight="700" fill="${inkC}">${titleTag}</text>
    </svg>
  `);
}

// ============================================================================
// MOCK CATALOG (8 ICONIC ALBUMS + MULTILINGUAL + INSTRUMENTAL + ARTISTS)
// ============================================================================

const ART_AUTECHRE = makeSleeveSvg({
  bg: '#0D0F0C',
  inkA: '#0053FD',
  inkB: '#C8FF00',
  inkC: '#EAE4D3',
  code: 'WARP-066',
  motif: 'grid',
  titleTag: 'AUTECHRE — LP5',
});

const ART_SAKAMOTO = makeSleeveSvg({
  bg: '#161210',
  inkA: '#E2A84B',
  inkB: '#D9381E',
  inkC: '#F2E8D5',
  code: 'RZCM-86312',
  motif: 'rings',
  titleTag: 'SAKAMOTO — ASYNC',
});

const ART_BOC = makeSleeveSvg({
  bg: '#1E1612',
  inkA: '#E85D22',
  inkB: '#3B9EAA',
  inkC: '#F2E5C6',
  code: 'WARP-101',
  motif: 'strata',
  titleTag: 'BOARDS OF CANADA — GEOGADDI',
});

const ART_OPN = makeSleeveSvg({
  bg: '#111422',
  inkA: '#1E40AF',
  inkB: '#FF48B0',
  inkC: '#EAE4D3',
  code: 'SW-017',
  motif: 'prism',
  titleTag: 'OPN — REPLICA',
});

const ART_NUJABES = makeSleeveSvg({
  bg: '#111C1B',
  inkA: '#0F766E',
  inkB: '#FFB511',
  inkC: '#F15060',
  code: 'HPD-005',
  motif: 'botanical',
  titleTag: 'NUJABES — MODAL SOUL',
});

const ART_FAYE = makeSleeveSvg({
  bg: '#141033',
  inkA: '#E11D74',
  inkB: '#00C2D1',
  inkC: '#F6E8EA',
  code: 'CP-50288',
  motif: 'orbit',
  titleTag: '王菲 · 浮躁 FUZAO',
});

const ART_APHEX = makeSleeveSvg({
  bg: '#0F110E',
  inkA: '#B8FF00',
  inkB: '#73826B',
  inkC: '#EAE4D3',
  code: 'AMB-3922',
  motif: 'glyph',
  titleTag: 'APHEX TWIN — SAW 85-92',
});

const ART_BROADCAST = makeSleeveSvg({
  bg: '#EFE7D4',
  inkA: '#FF3B1F',
  inkB: '#3255A4',
  inkC: '#141312',
  code: 'WARP-136',
  motif: 'halftone',
  titleTag: 'BROADCAST — TENDER BUTTONS',
});

const MOCK_ARTISTS: ArtistSummary[] = [
  {
    id: 'deezer:artist:autechre',
    provider: 'deezer',
    providerId: 'autechre',
    name: 'Autechre',
    imageUrl: ART_AUTECHRE,
    followers: 418200,
    albumCount: 15,
    genres: ['IDM', 'Generative Electronic', 'Electroacoustic'],
  },
  {
    id: 'netease:artist:sakamoto',
    provider: 'netease',
    providerId: 'sakamoto',
    name: '坂本龍一 (Ryuichi Sakamoto)',
    imageUrl: ART_SAKAMOTO,
    followers: 1290400,
    albumCount: 24,
    genres: ['Modern Classical', 'Ambient', 'Electroacoustic'],
  },
  {
    id: 'deezer:artist:boc',
    provider: 'deezer',
    providerId: 'boc',
    name: 'Boards of Canada',
    imageUrl: ART_BOC,
    followers: 865000,
    albumCount: 9,
    genres: ['IDM', 'Hauntology', 'Analog Downtempo'],
  },
  {
    id: 'deezer:artist:opn',
    provider: 'deezer',
    providerId: 'opn',
    name: 'Oneohtrix Point Never',
    imageUrl: ART_OPN,
    followers: 312900,
    albumCount: 11,
    genres: ['Experimental', 'Plunderphonics', 'Electronic'],
  },
  {
    id: 'netease:artist:nujabes',
    provider: 'netease',
    providerId: 'nujabes',
    name: 'Nujabes',
    imageUrl: ART_NUJABES,
    followers: 2140000,
    albumCount: 6,
    genres: ['Jazz Hop', 'Instrumental Hip-Hop', 'Shibuya-kei'],
  },
  {
    id: 'netease:artist:faye',
    provider: 'netease',
    providerId: 'faye',
    name: '王菲 (Faye Wong)',
    imageUrl: ART_FAYE,
    followers: 6420000,
    albumCount: 19,
    genres: ['Dream Pop', 'Art Pop', 'Mandopop'],
  },
  {
    id: 'deezer:artist:aphex',
    provider: 'deezer',
    providerId: 'aphex',
    name: 'Aphex Twin',
    imageUrl: ART_APHEX,
    followers: 1980000,
    albumCount: 14,
    genres: ['Ambient Techno', 'IDM', 'Acid'],
  },
  {
    id: 'local:artist:broadcast',
    provider: 'local',
    providerId: 'broadcast',
    name: 'Broadcast',
    imageUrl: ART_BROADCAST,
    followers: 394000,
    albumCount: 7,
    genres: ['Avant-Pop', 'Psychedelic Electronic', 'Krautrock'],
  },
];

const MOCK_ALBUMS: AlbumSummary[] = [
  {
    id: 'deezer:album:lp5',
    provider: 'deezer',
    providerId: 'lp5',
    title: 'LP5',
    artistName: 'Autechre',
    artistId: 'deezer:artist:autechre',
    artworkUrl: ART_AUTECHRE,
    releaseDate: '1998-07-13',
    releaseYear: 1998,
    releaseType: 'album',
    trackCount: 4,
    genre: 'IDM / Generative',
    label: 'Warp Records',
    catalogNumber: 'WARP-066',
    isSaved: true,
  },
  {
    id: 'netease:album:async',
    provider: 'netease',
    providerId: 'async',
    title: 'async · 異次元',
    artistName: '坂本龍一 (Ryuichi Sakamoto)',
    artistId: 'netease:artist:sakamoto',
    artworkUrl: ART_SAKAMOTO,
    releaseDate: '2017-03-29',
    releaseYear: 2017,
    releaseType: 'album',
    trackCount: 4,
    genre: 'Ambient / Modern Classical',
    label: 'commmons / Milan',
    catalogNumber: 'RZCM-86312',
    isSaved: true,
  },
  {
    id: 'deezer:album:geogaddi',
    provider: 'deezer',
    providerId: 'geogaddi',
    title: 'Geogaddi',
    artistName: 'Boards of Canada',
    artistId: 'deezer:artist:boc',
    artworkUrl: ART_BOC,
    releaseDate: '2002-02-18',
    releaseYear: 2002,
    releaseType: 'album',
    trackCount: 4,
    genre: 'Hauntology / IDM',
    label: 'Warp Records',
    catalogNumber: 'WARP-101',
    isSaved: false,
  },
  {
    id: 'deezer:album:replica',
    provider: 'deezer',
    providerId: 'replica',
    title: 'Replica',
    artistName: 'Oneohtrix Point Never',
    artistId: 'deezer:artist:opn',
    artworkUrl: ART_OPN,
    releaseDate: '2011-11-08',
    releaseYear: 2011,
    releaseType: 'album',
    trackCount: 4,
    genre: 'Plunderphonics',
    label: 'Software Recording Co.',
    catalogNumber: 'SW-017',
    isSaved: false,
  },
  {
    id: 'netease:album:modalsoul',
    provider: 'netease',
    providerId: 'modalsoul',
    title: 'Modal Soul',
    artistName: 'Nujabes',
    artistId: 'netease:artist:nujabes',
    artworkUrl: ART_NUJABES,
    releaseDate: '2005-11-11',
    releaseYear: 2005,
    releaseType: 'album',
    trackCount: 4,
    genre: 'Jazz Hop',
    label: 'Hydeout Productions',
    catalogNumber: 'HPD-005',
    isSaved: true,
  },
  {
    id: 'netease:album:fuzao',
    provider: 'netease',
    providerId: 'fuzao',
    title: '浮躁 (Fuzao)',
    artistName: '王菲 (Faye Wong)',
    artistId: 'netease:artist:faye',
    artworkUrl: ART_FAYE,
    releaseDate: '1996-06-03',
    releaseYear: 1996,
    releaseType: 'album',
    trackCount: 4,
    genre: 'Dream Pop / Art Pop',
    label: 'Cinepoly',
    catalogNumber: 'CP-50288',
    isSaved: false,
  },
  {
    id: 'deezer:album:saw8592',
    provider: 'deezer',
    providerId: 'saw8592',
    title: 'Selected Ambient Works 85-92',
    artistName: 'Aphex Twin',
    artistId: 'deezer:artist:aphex',
    artworkUrl: ART_APHEX,
    releaseDate: '1992-11-09',
    releaseYear: 1992,
    releaseType: 'album',
    trackCount: 4,
    genre: 'Ambient Techno',
    label: 'Apollo / R&S',
    catalogNumber: 'AMB-3922',
    isSaved: true,
  },
  {
    id: 'local:album:tenderbuttons',
    provider: 'local',
    providerId: 'tenderbuttons',
    title: 'Tender Buttons',
    artistName: 'Broadcast',
    artistId: 'local:artist:broadcast',
    artworkUrl: ART_BROADCAST,
    releaseDate: '2005-09-19',
    releaseYear: 2005,
    releaseType: 'album',
    trackCount: 4,
    genre: 'Avant-Pop / Electronic',
    label: 'Warp Records',
    catalogNumber: 'WARP-136',
    isSaved: true,
  },
];

function mkTrack(
  album: AlbumSummary,
  num: number,
  slug: string,
  title: string,
  durationMs: number,
  extra?: Partial<Track>
): Track {
  return {
    id: `${album.provider}:track:${slug}`,
    provider: album.provider,
    providerId: slug,
    title,
    artistName: album.artistName,
    artistId: album.artistId,
    albumTitle: album.title,
    albumId: album.id,
    albumArtist: album.artistName,
    trackNumber: num,
    discNumber: 1,
    durationMs,
    artworkUrl: album.artworkUrl,
    publicArtworkUrl: null,
    previewUrl: null,
    streamUri: album.provider === 'local' ? `D:\\Music\\Broadcast\\Tender Buttons\\0${num} ${title}.flac` : null,
    isrc: `SYN${album.releaseYear ?? 2000}000${num}`,
    releaseYear: album.releaseYear,
    explicit: false,
    bitrateKbps: album.provider === 'local' ? 1142 : 320,
    format: album.provider === 'local' ? 'FLAC' : 'MP3',
    isFavorite: num === 1 && album.isSaved,
    isPreviewOnly: album.provider === 'deezer',
    ...extra,
  };
}

const TRACKS_BY_ALBUM: Record<string, Track[]> = {
  'deezer:album:lp5': [
    mkTrack(MOCK_ALBUMS[0], 1, 'ae-acroyear2', 'Acroyear2', 519000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[0], 2, 'ae-777', '777', 349000),
    mkTrack(MOCK_ALBUMS[0], 3, 'ae-rae', 'Rae', 433000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[0], 4, 'ae-vosein', 'Vose In', 321000),
  ],
  'netease:album:async': [
    mkTrack(MOCK_ALBUMS[1], 1, 'rs-andata', 'andata (異次元序曲)', 274000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[1], 2, 'rs-solari', 'solari', 268000),
    mkTrack(MOCK_ALBUMS[1], 3, 'rs-fullmoon', 'fullmoon · 満月', 202000),
    mkTrack(MOCK_ALBUMS[1], 4, 'rs-walker', 'walker', 252000),
  ],
  'deezer:album:geogaddi': [
    mkTrack(MOCK_ALBUMS[2], 1, 'boc-musicismath', 'Music Is Math', 321000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[2], 2, 'boc-gyroscope', 'Gyroscope', 214000),
    mkTrack(MOCK_ALBUMS[2], 3, 'boc-julie', 'Julie and Candy', 330000),
    mkTrack(MOCK_ALBUMS[2], 4, 'boc-1969', '1969', 259000),
  ],
  'deezer:album:replica': [
    mkTrack(MOCK_ALBUMS[3], 1, 'opn-replica', 'Replica', 275000),
    mkTrack(MOCK_ALBUMS[3], 2, 'opn-sleepdealer', 'Sleep Dealer', 190000),
    mkTrack(MOCK_ALBUMS[3], 3, 'opn-power', 'Power of Persuasion', 210000),
    mkTrack(MOCK_ALBUMS[3], 4, 'opn-nassau', 'Nassau', 282000),
  ],
  'netease:album:modalsoul': [
    mkTrack(MOCK_ALBUMS[4], 1, 'nuj-feather', 'Feather (feat. Cise Starr & Akin)', 175000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[4], 2, 'nuj-reflection', 'Reflection Eternal', 257000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[4], 3, 'nuj-luv3', 'Luv(sic.) Pt. 3 (feat. Shing02)', 336000),
    mkTrack(MOCK_ALBUMS[4], 4, 'nuj-horizon', 'Horizon', 440000),
  ],
  'netease:album:fuzao': [
    mkTrack(MOCK_ALBUMS[5], 1, 'fw-wuchang', '無常 (Impermanence)', 154000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[5], 2, 'fw-fuzao', '浮躁 (Restless)', 142000),
    mkTrack(MOCK_ALBUMS[5], 3, 'fw-xiangxiang', '想像 (Imagination)', 219000),
    mkTrack(MOCK_ALBUMS[5], 4, 'fw-ye', '野三坡 (Yesanpo)', 231000),
  ],
  'deezer:album:saw8592': [
    mkTrack(MOCK_ALBUMS[6], 1, 'afx-xtal', 'Xtal', 294000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[6], 2, 'afx-tha', 'Tha', 546000),
    mkTrack(MOCK_ALBUMS[6], 3, 'afx-pulsewidth', 'Pulsewidth', 226000),
    mkTrack(MOCK_ALBUMS[6], 4, 'afx-heliosphan', 'Heliosphan', 291000),
  ],
  'local:album:tenderbuttons': [
    mkTrack(MOCK_ALBUMS[7], 1, 'bc-ifoundthef', 'I Found the F', 142000, { isFavorite: true }),
    mkTrack(MOCK_ALBUMS[7], 2, 'bc-blackcat', 'Black Cat', 238000),
    mkTrack(MOCK_ALBUMS[7], 3, 'bc-tender', 'Tender Buttons', 171000),
    mkTrack(MOCK_ALBUMS[7], 4, 'bc-americasboy', "America's Boy", 215000),
  ],
};

const ALL_MOCK_TRACKS: Track[] = Object.values(TRACKS_BY_ALBUM).flat();

const ALBUM_DESCRIPTIONS: Record<string, string> = {
  'deezer:album:lp5':
    'Precision-machined algorithmic percussion and crystalline FM counterpoint. Pressed on matte archival stock — a foundational blueprint for generative electronic architecture.',
  'netease:album:async':
    'Composed as the imaginary soundtrack for an unmade Andrei Tarkovsky film. Acoustic instruments, rain-soaked resonance, and multilingual spoken fragments suspended in silence.',
  'deezer:album:geogaddi':
    'Analog tape saturation, mathematical numerology, and sun-faded educational filmstrip psychedelia carved across 66 minutes of haunted Scottish electronics.',
  'deezer:album:replica':
    '1980s television broadcast commercials fractured into surrealist piano loops, ghost voices, and high-contrast xerographic stasis.',
  'netease:album:modalsoul':
    'Warm Rhodes chords, dusty SP-1200 swing, and kinetic jazz instrumentation bridging Tokyo Shibuya record bins with meditative lyricism.',
  'netease:album:fuzao':
    'Faye Wong at her most avant-garde and uncompromising — co-produced with Cocteau Twins and Dou Wei, dissolving Mandopop conventions into ethereal dream-pop abstraction.',
  'deezer:album:saw8592':
    'Pure instrumental analog euphoria recorded to cassette in Cornwall. Zero vocals — built for deep spatial immersion and WebGL generative visuals.',
  'local:album:tenderbuttons':
    'Archived 24-bit FLAC pressing. Minimalist drum-machine motorik, deadpan monochrome synth-pop, and warm tape hiss from Birmingham.',
};

// ============================================================================
// MOCK SYNCED WORD-BY-WORD LYRICS + MULTILINGUAL + INSTRUMENTAL
// ============================================================================

function buildWordLine(
  startMs: number,
  endMs: number,
  text: string,
  extra?: { translation?: string; romanization?: string; isBackground?: boolean }
) {
  const words = text.split(/(\s+)/).filter((w) => w.length > 0);
  const wordTokens = words.filter((w) => w.trim().length > 0);
  const step = wordTokens.length > 0 ? (endMs - startMs) / wordTokens.length : endMs - startMs;
  let cursor = startMs;
  const syllables = words.map((token) => {
    if (token.trim().length === 0) {
      return { startMs: Math.round(cursor), endMs: Math.round(cursor), text: token };
    }
    const s = Math.round(cursor);
    cursor += step;
    const e = Math.round(cursor);
    return { startMs: s, endMs: e, text: token };
  });
  return {
    startMs,
    endMs,
    text,
    translation: extra?.translation ?? null,
    romanization: extra?.romanization ?? null,
    syllables,
    isBackground: extra?.isBackground ?? false,
  };
}

const MOCK_LYRICS_BY_TRACK: Record<string, LyricsDocument> = {
  // Instrumental tracks (explicitly tests instrumental fullscreen mode!)
  'deezer:track:afx-xtal': {
    trackId: 'deezer:track:afx-xtal',
    source: 'lrclib',
    hasWordSync: false,
    hasLineSync: false,
    isInstrumental: true,
    language: 'zxx',
    lines: [],
    plainText: null,
  },
  'deezer:track:ae-acroyear2': {
    trackId: 'deezer:track:ae-acroyear2',
    source: 'lrclib',
    hasWordSync: false,
    hasLineSync: false,
    isInstrumental: true,
    language: 'zxx',
    lines: [],
    plainText: null,
  },
  'deezer:track:boc-musicismath': {
    trackId: 'deezer:track:boc-musicismath',
    source: 'lrclib',
    hasWordSync: false,
    hasLineSync: false,
    isInstrumental: true,
    language: 'zxx',
    lines: [],
    plainText: null,
  },
  'netease:track:rs-andata': {
    trackId: 'netease:track:rs-andata',
    source: 'netease',
    hasWordSync: false,
    hasLineSync: false,
    isInstrumental: true,
    language: 'zxx',
    lines: [],
    plainText: null,
  },

  // Word-by-word synced English (Nujabes — Feather)
  'netease:track:nuj-feather': {
    trackId: 'netease:track:nuj-feather',
    source: 'netease',
    hasWordSync: true,
    hasLineSync: true,
    isInstrumental: false,
    language: 'en',
    lines: [
      buildWordLine(4000, 10500, 'Light as a feather when I am floating through', {
        translation: '羽のように軽く、光の中を漂うように',
      }),
      buildWordLine(10800, 17400, 'Reading through the daily news, measuring the static hue', {
        translation: '日々の便りを読み解き、静電気の色を測る',
      }),
      buildWordLine(17800, 24500, 'Drifting on the silver chord across the midnight avenue', {
        translation: '真夜中の大通りを銀の和音で滑走する',
      }),
      buildWordLine(25000, 32000, 'Every pulse a printed frame, every breath a quiet cue', {
        translation: '脈動は印刷された一コマ、呼吸は静かな合図',
      }),
      buildWordLine(32600, 40000, 'Hold the rhythm in the ink, let the analog renew', {
        translation: 'インクの中にリズムを留め、アナログを蘇らせる',
      }),
      buildWordLine(40500, 49000, 'Float above the paper grain until the sky turns cobalt blue', {
        translation: '紙の粒子の上を浮かび、空がコバルトブルーに染まるまで',
      }),
    ],
    plainText:
      'Light as a feather when I am floating through\nReading through the daily news, measuring the static hue\nDrifting on the silver chord across the midnight avenue',
  },

  // Word-by-word synced Japanese with English translation + Romaji (Sakamoto — fullmoon)
  'netease:track:rs-fullmoon': {
    trackId: 'netease:track:rs-fullmoon',
    source: 'netease',
    hasWordSync: true,
    hasLineSync: true,
    isInstrumental: false,
    language: 'ja',
    lines: [
      buildWordLine(3000, 11000, '僕たちは 自分の 命が いつ 終わるのか 知らずに 生きている', {
        translation: 'Because we do not know when we will die, we get to think of life as an inexhaustible well.',
        romanization: 'Bokutachi wa jibun no inochi ga itsu owaru no ka shirazu ni ikite iru',
      }),
      buildWordLine(11800, 20000, 'けれど すべての 出来事は ほんの数回しか 起こらない', {
        translation: 'Yet everything happens only a certain number of times, and a very small number really.',
        romanization: 'Keredo subete no dekigoto wa honno suukai shika okoranai',
      }),
      buildWordLine(20600, 29000, 'あと 何回 満月が 昇るのを 見られるだろうか', {
        translation: 'How many more times will you watch the full moon rise?',
        romanization: 'Ato nankai mangetsu ga noboru no wo mirareru darou ka',
      }),
      buildWordLine(29800, 38500, 'おそらく 二十回 それでも すべては 無限に 思える', {
        translation: 'Perhaps twenty. And yet it all seems limitless.',
        romanization: 'Osoraku nijukkai, soredemo subete wa mugen ni omoeru',
      }),
    ],
    plainText: '僕たちは自分の命がいつ終わるのか知らずに生きている',
  },

  // Word-by-word synced Mandarin Chinese with English translation + Pinyin (Faye Wong — 無常)
  'netease:track:fw-wuchang': {
    trackId: 'netease:track:fw-wuchang',
    source: 'netease',
    hasWordSync: true,
    hasLineSync: true,
    isInstrumental: false,
    language: 'zh',
    lines: [
      buildWordLine(3500, 10200, '無常 的 風 吹過 寂靜 的 窗台', {
        translation: 'Winds of impermanence sweep across the quiet windowsill',
        romanization: 'Wu chang de feng chui guo ji jing de chuang tai',
      }),
      buildWordLine(10800, 18000, '一切 如 煙 散落 在 浮躁 的 雲海', {
        translation: 'All dissolves like smoke into a restless sea of clouds',
        romanization: 'Yi qie ru yan san luo zai fu zao de yun hai',
      }),
      buildWordLine(18600, 26000, '沒有 終點 的 夢 在 暗室 裡 盛開', {
        translation: 'Dreams without destination bloom inside the darkroom',
        romanization: 'Mei you zhong dian de meng zai an shi li sheng kai',
      }),
      buildWordLine(26800, 35000, '聽見 遠方 的 鐘聲 輕輕 搖擺', {
        translation: 'Hearing distant bells swaying gently in the air',
        romanization: 'Ting jian yuan fang de zhong sheng qing qing yao bai',
      }),
    ],
    plainText: '無常的風吹過寂靜的窗台\n一切如煙散落在浮躁的雲海',
  },

  // Word-by-word synced English (Broadcast — I Found the F)
  'local:track:bc-ifoundthef': {
    trackId: 'local:track:bc-ifoundthef',
    source: 'local',
    hasWordSync: true,
    hasLineSync: true,
    isInstrumental: false,
    language: 'en',
    lines: [
      buildWordLine(2500, 9000, 'I found the frequency buried in the static snow'),
      buildWordLine(9400, 16200, 'Black ink traces spinning round the stereo'),
      buildWordLine(16800, 23800, 'Paper needles ticking at a steady pace'),
      buildWordLine(24200, 31500, 'Signal folding gently into velvet space'),
      buildWordLine(32000, 40000, 'Every note a diagram of light and shade'),
      buildWordLine(40600, 48500, 'Hold the dial steady till the echoes fade'),
    ],
    plainText:
      'I found the frequency buried in the static snow\nBlack ink traces spinning round the stereo',
  },
};

function getMockLyricsForTrack(track: Track): LyricsDocument {
  const exact = MOCK_LYRICS_BY_TRACK[track.id];
  if (exact) return exact;

  // Aphex Twin, Autechre, Boards of Canada, and OPN default to instrumental
  if (
    track.artistId === 'deezer:artist:aphex' ||
    track.artistId === 'deezer:artist:autechre' ||
    track.artistId === 'deezer:artist:boc' ||
    track.artistId === 'deezer:artist:opn'
  ) {
    return {
      trackId: track.id,
      source: 'lrclib',
      hasWordSync: false,
      hasLineSync: false,
      isInstrumental: true,
      language: 'zxx',
      lines: [],
      plainText: null,
    };
  }

  // Fallback synced lines for vocal albums
  return {
    trackId: track.id,
    source: 'lrclib',
    hasWordSync: true,
    hasLineSync: true,
    isInstrumental: false,
    language: 'en',
    lines: [
      buildWordLine(2000, 9500, `${track.title} — drifting across the warm analog groove`),
      buildWordLine(10000, 18000, `Signals aligned in ${track.albumTitle}`),
      buildWordLine(18600, 27000, 'Static turns to melody beneath the pressing plate'),
      buildWordLine(27600, 36000, 'Every measure etched in high-contrast ink and light'),
    ],
    plainText: `${track.title} — drifting across the warm analog groove`,
  };
}

// ============================================================================
// BROWSER PREVIEW ENGINE (Interactive In-Memory State when NOT in Tauri)
// ============================================================================

const PREVIEW_SETTINGS_STORAGE_KEY = 'synapse.preview.settings.v1';
const PREVIEW_QUEUE_STORAGE_KEY = 'synapse.preview.queue.v1';

type Listener<T> = (payload: T) => void;

function providerLabel(provider: 'local' | 'spotify' | 'netease'): string {
  return provider === 'local' ? 'local file' : provider === 'spotify' ? 'Spotify' : 'NetEase';
}

const DIAGNOSTIC_IDS: readonly SpotifyDiagnosticId[] = ['session', 'search', 'stream'];
const DIAGNOSTIC_STATUSES = new Set(['ok', 'error', 'skipped']);

/** Keeps only well-formed checks, one per id, in session → search → stream order. */
function normalizeDiagnostics(raw: unknown): SpotifyDiagnosticCheck[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: SpotifyDiagnosticCheck[] = [];
  for (const id of DIAGNOSTIC_IDS) {
    const hit = list.find(
      (c): c is SpotifyDiagnosticCheck =>
        Boolean(c) && typeof c === 'object' && (c as SpotifyDiagnosticCheck).id === id
    );
    if (!hit) continue;
    out.push({
      id,
      status: DIAGNOSTIC_STATUSES.has(hit.status) ? hit.status : 'error',
      detail: typeof hit.detail === 'string' ? hit.detail : '',
    });
  }
  return out;
}

class BrowserPreviewBackend {
  private settings: AppSettings;
  private savedAlbums: AlbumSummary[];
  private favoriteTrackIds: Set<string>;
  private playlists: Playlist[];
  private history: HistoryEntry[];
  private localFolders: string[];
  private extraLocalTracks: Track[] = [];
  private snapshot: PlaybackSnapshot;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private lastTickMs = 0;

  private playbackListeners = new Set<Listener<PlaybackSnapshot>>();
  private scanListeners = new Set<Listener<ScanProgressEvent>>();
  private providerListeners = new Set<Listener<ProviderStatus>>();
  private toastListeners = new Set<Listener<ToastEvent>>();
  private libraryUpdatedListeners = new Set<() => void>();

  private spotifyConnected = false;
  private neteaseConnected = false;
  private lastfmConnected = false;
  private lastfmPendingScrobbles = 3;
  private lastfmAuth: LastfmConnectStatus | null = null;
  private lastfmAuthTimer: ReturnType<typeof setTimeout> | null = null;
  private lastfmAuthListeners = new Set<Listener<LastfmConnectStatus>>();
  private discordConnected = false;
  /** Track whose simulated 30-second preview clip is "playing" (browser preview only). */
  private previewClipTrackId: string | null = null;

  constructor() {
    this.settings = this.loadPersistedSettings();
    this.savedAlbums = MOCK_ALBUMS.filter((a) => a.isSaved).map((a) => ({ ...a }));
    this.favoriteTrackIds = new Set(ALL_MOCK_TRACKS.filter((t) => t.isFavorite).map((t) => t.id));
    this.localFolders = ['D:\\Music\\Archival_FLAC'];

    const initialTracks = [
      TRACKS_BY_ALBUM['netease:album:modalsoul'][0],
      TRACKS_BY_ALBUM['deezer:album:saw8592'][0],
      TRACKS_BY_ALBUM['netease:album:async'][2],
      TRACKS_BY_ALBUM['netease:album:fuzao'][0],
      TRACKS_BY_ALBUM['local:album:tenderbuttons'][0],
    ];

    this.playlists = [
      {
        id: 'local:playlist:late-night-codex',
        name: 'Late Night Tapestry',
        description: 'High-contrast ambient, jazz-hop, and generative electronic pressings.',
        artworkUrl: ART_NUJABES,
        provider: 'local',
        trackCount: initialTracks.length,
        createdAt: Date.now() - 86400_000 * 12,
        updatedAt: Date.now() - 3600_000 * 4,
        tracks: initialTracks,
      },
      {
        id: 'local:playlist:instrumental-study',
        name: 'Instrumental Studies',
        description: 'Wordless acoustic and electronic landscapes curated for late-night listening.',
        artworkUrl: ART_APHEX,
        provider: 'local',
        trackCount: 3,
        createdAt: Date.now() - 86400_000 * 5,
        updatedAt: Date.now() - 3600_000 * 1,
        tracks: [
          TRACKS_BY_ALBUM['deezer:album:saw8592'][0],
          TRACKS_BY_ALBUM['deezer:album:lp5'][0],
          TRACKS_BY_ALBUM['deezer:album:geogaddi'][0],
        ],
      },
    ];

    this.history = [
      { id: 1, playedAt: Date.now() - 1000 * 60 * 14, track: TRACKS_BY_ALBUM['netease:album:modalsoul'][0] },
      { id: 2, playedAt: Date.now() - 1000 * 60 * 32, track: TRACKS_BY_ALBUM['deezer:album:saw8592'][0] },
      { id: 3, playedAt: Date.now() - 1000 * 60 * 58, track: TRACKS_BY_ALBUM['netease:album:async'][2] },
      { id: 4, playedAt: Date.now() - 1000 * 60 * 95, track: TRACKS_BY_ALBUM['local:album:tenderbuttons'][0] },
    ];

    const startQueue = [...TRACKS_BY_ALBUM['netease:album:modalsoul']];
    this.snapshot = {
      isPlaying: false,
      isBuffering: false,
      currentTrack: startQueue[0],
      positionMs: 12400,
      durationMs: startQueue[0].durationMs,
      volume: this.settings.volume,
      muted: false,
      shuffle: false,
      repeatMode: 'off',
      queue: startQueue,
      queueIndex: 0,
      shuffleMode: 'tracks',
      queueOrigin: [],
      playNextCount: 0,
      queueHistory: [],
      queueUndoDepth: 0,
      audioCaptureActive: 'Preview Audio Engine',
      error: null,
    };
    this.restoreQueueState();
  }

  // ---- Queue (engine shared in spirit with commands/queue.rs) ----

  private queueUndoStack: Q.QueueUndo[] = [];

  /** The snapshot always carries every queue field (set in the constructor). */
  private get qs(): Q.QueueState {
    return this.snapshot as PlaybackSnapshot & Q.QueueState;
  }

  private restoreQueueState(): void {
    if (typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(PREVIEW_QUEUE_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<Q.QueueState>;
      if (!Array.isArray(saved.queue)) return;
      Object.assign(this.snapshot, {
        currentTrack: saved.currentTrack ?? saved.queue[saved.queueIndex ?? 0] ?? null,
        queue: saved.queue,
        queueIndex: saved.queueIndex ?? 0,
        shuffle: !!saved.shuffle,
        shuffleMode: saved.shuffleMode ?? 'tracks',
        repeatMode: saved.repeatMode ?? 'off',
        queueOrigin: saved.queueOrigin ?? [],
        playNextCount: saved.playNextCount ?? 0,
        queueHistory: saved.queueHistory ?? [],
      });
      this.snapshot.durationMs = this.snapshot.currentTrack?.durationMs ?? 0;
      this.snapshot.positionMs = 0;
    } catch {
      // ignore corrupt state
    }
  }

  private persistQueueState(): void {
    if (typeof window === 'undefined') return;
    if (window.localStorage.getItem('synapse.private') === '1') return;
    const s = this.qs;
    try {
      window.localStorage.setItem(
        PREVIEW_QUEUE_STORAGE_KEY,
        JSON.stringify({
          currentTrack: s.currentTrack,
          queue: s.queue,
          queueIndex: s.queueIndex,
          shuffle: s.shuffle,
          shuffleMode: s.shuffleMode,
          repeatMode: s.repeatMode,
          queueOrigin: s.queueOrigin,
          playNextCount: s.playNextCount,
          queueHistory: s.queueHistory,
        })
      );
    } catch {
      // ignore storage quota / private mode
    }
  }

  private editQueue(edit: (s: Q.QueueState) => void): PlaybackSnapshot {
    const before = Q.captureQueue(this.qs);
    edit(this.qs);
    if (Q.queueDiffers(before, this.qs)) {
      this.queueUndoStack = [...this.queueUndoStack, before].slice(-Q.UNDO_CAP);
    }
    this.snapshot.queueUndoDepth = this.queueUndoStack.length;
    this.persistQueueState();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  /** Starts `track` as the current track (queue position already set by the engine). */
  private startQueued(track: Track | null): PlaybackSnapshot {
    if (!track) return this.getPlaybackState();
    this.previewClipTrackId = null;
    this.snapshot.currentTrack = track;
    this.snapshot.durationMs = track.durationMs;
    this.snapshot.positionMs = 0;
    this.snapshot.isPlaying = true;
    this.snapshot.isBuffering = false;
    this.snapshot.error = null;
    this.recordHistory(track);
    this.persistQueueState();
    this.ensureClock();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  private loadPersistedSettings(): AppSettings {
    if (typeof window === 'undefined') return { ...DEFAULT_APP_SETTINGS };
    try {
      const raw = window.localStorage.getItem(PREVIEW_SETTINGS_STORAGE_KEY);
      if (!raw) return { ...DEFAULT_APP_SETTINGS };
      return { ...DEFAULT_APP_SETTINGS, ...JSON.parse(raw) };
    } catch {
      return { ...DEFAULT_APP_SETTINGS };
    }
  }

  private persistSettings(): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(PREVIEW_SETTINGS_STORAGE_KEY, JSON.stringify(this.settings));
    } catch {
      // ignore storage quota / private mode
    }
  }

  /**
   * Browser preview never outputs audio, so the path is honest about that: no device, no sample
   * rates, and a reason that says it is simulated. Catalog tracks (Deezer/MusicBrainz) get a
   * pretend match that follows the playback preference, and a simulated 30-second preview clip.
   */
  private buildPlaybackPath(track: Track | null): PlaybackPath | null {
    if (!track) return null;
    if (this.previewClipTrackId === track.id) {
      return {
        source: 'preview',
        format: null,
        bitrateKbps: null,
        outputDevice: null,
        outputSampleRate: null,
        sourceSampleRate: null,
        reason: 'Browser preview: simulated 30-second preview clip. No audio is playing.',
      };
    }
    const base = {
      outputDevice: null,
      outputSampleRate: null,
      sourceSampleRate: null,
    };
    if (track.provider === 'local' || track.provider === 'spotify' || track.provider === 'netease') {
      return {
        ...base,
        source: track.provider,
        format: track.format ?? null,
        bitrateKbps: track.bitrateKbps ?? null,
        reason: `Browser preview: simulated ${providerLabel(track.provider)} playback. No audio is playing.`,
      };
    }
    const pref = this.settings.playbackPreference ?? 'auto';
    const source: 'local' | 'spotify' =
      pref === 'local' ? 'local' : pref === 'spotify' ? 'spotify' : this.spotifyConnected ? 'spotify' : 'local';
    return {
      ...base,
      source,
      format: null,
      bitrateKbps: null,
      reason: `Browser preview: simulated ${providerLabel(source)} match for a catalog track (preference: ${pref}). No audio is playing.`,
    };
  }

  private isPreviewAvailable(track: Track | null): boolean {
    return Boolean(track && (track.previewUrl || track.provider === 'deezer'));
  }

  private decorateSnapshot(): PlaybackSnapshot {
    const track = this.snapshot.currentTrack;
    if (this.previewClipTrackId && this.previewClipTrackId !== track?.id) {
      this.previewClipTrackId = null;
    }
    return {
      ...this.snapshot,
      queue: [...this.snapshot.queue],
      playbackPath: this.buildPlaybackPath(track),
      previewAvailable: this.isPreviewAvailable(track),
    };
  }

  private emitPlayback(): void {
    const snap = this.decorateSnapshot();
    this.playbackListeners.forEach((fn) => fn(snap));
  }

  private emitProviderStatus(): void {
    const status = this.getProviderStatus();
    this.providerListeners.forEach((fn) => fn(status));
  }

  private emitToast(level: ToastEvent['level'], message: string): void {
    this.toastListeners.forEach((fn) => fn({ level, message }));
  }

  private ensureClock(): void {
    if (this.snapshot.isPlaying && !this.playbackTimer) {
      this.lastTickMs = Date.now();
      this.playbackTimer = setInterval(() => {
        const now = Date.now();
        const delta = Math.max(0, now - this.lastTickMs);
        this.lastTickMs = now;
        if (!this.snapshot.isPlaying || !this.snapshot.currentTrack) return;

        const nextPos = this.snapshot.positionMs + delta;
        if (nextPos >= this.snapshot.durationMs) {
          if (this.snapshot.repeatMode === 'one') {
            this.snapshot.positionMs = 0;
            this.emitPlayback();
          } else {
            this.nextTrack(true);
          }
        } else {
          this.snapshot.positionMs = nextPos;
          this.emitPlayback();
        }
      }, 250);
    } else if (!this.snapshot.isPlaying && this.playbackTimer) {
      clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }
  }

  private recordHistory(track: Track): void {
    this.history.unshift({
      id: Date.now(),
      playedAt: Date.now(),
      track,
    });
    if (this.history.length > 100) {
      this.history.length = 100;
    }
  }

  onPlaybackState(fn: Listener<PlaybackSnapshot>): () => void {
    this.playbackListeners.add(fn);
    return () => this.playbackListeners.delete(fn);
  }

  onScanProgress(fn: Listener<ScanProgressEvent>): () => void {
    this.scanListeners.add(fn);
    return () => this.scanListeners.delete(fn);
  }

  onProviderStatus(fn: Listener<ProviderStatus>): () => void {
    this.providerListeners.add(fn);
    return () => this.providerListeners.delete(fn);
  }

  onToast(fn: Listener<ToastEvent>): () => void {
    this.toastListeners.add(fn);
    return () => this.toastListeners.delete(fn);
  }

  onLibraryUpdated(fn: () => void): () => void {
    this.libraryUpdatedListeners.add(fn);
    return () => this.libraryUpdatedListeners.delete(fn);
  }

  private decorateAlbum(a: AlbumSummary): AlbumSummary {
    return {
      ...a,
      isSaved: this.savedAlbums.some((s) => s.id === a.id),
    };
  }

  private decorateTrack(t: Track): Track {
    return {
      ...t,
      isFavorite: this.favoriteTrackIds.has(t.id),
    };
  }

  discoverHome(): DiscoverPayload {
    const decorated = MOCK_ALBUMS.map((a) => this.decorateAlbum(a));
    return {
      featuredAlbums: [decorated[0], decorated[1], decorated[4], decorated[5]],
      chartAlbums: decorated,
      chartTracks: [
        this.decorateTrack(TRACKS_BY_ALBUM['netease:album:modalsoul'][0]),
        this.decorateTrack(TRACKS_BY_ALBUM['deezer:album:saw8592'][0]),
        this.decorateTrack(TRACKS_BY_ALBUM['netease:album:async'][2]),
        this.decorateTrack(TRACKS_BY_ALBUM['netease:album:fuzao'][0]),
        this.decorateTrack(TRACKS_BY_ALBUM['deezer:album:lp5'][0]),
        this.decorateTrack(TRACKS_BY_ALBUM['local:album:tenderbuttons'][0]),
      ],
      editorialShelves: [
        {
          id: 'shelf-codex',
          code: 'Edition 01 · Generative',
          title: 'Algorithmic & Tape Architecture',
          subtitle: 'Warp, Apollo & Software pressings curated for deep listening',
          albums: [decorated[0], decorated[2], decorated[3], decorated[6]],
        },
        {
          id: 'shelf-multilingual',
          code: 'Edition 02 · Trans-Pacific',
          title: 'Tokyo, Hong Kong & Electroacoustic Poetics',
          subtitle: 'Synced Japanese, Mandarin & bilingual lyric editions',
          albums: [decorated[1], decorated[4], decorated[5], decorated[7]],
        },
      ],
      recentLocalAlbums: decorated.filter((a) => a.provider === 'local'),
    };
  }

  searchCatalog(query: string, providerFilter?: string | null): SearchResults {
    const q = query.trim().toLowerCase();
    const filter = providerFilter && providerFilter !== 'all' ? providerFilter.toLowerCase() : null;

    const matchProvider = (p: string) => !filter || p.toLowerCase() === filter;

    const albums = MOCK_ALBUMS.filter((a) => {
      if (!matchProvider(a.provider)) return false;
      if (!q) return true;
      return (
        a.title.toLowerCase().includes(q) ||
        a.artistName.toLowerCase().includes(q) ||
        (a.genre ?? '').toLowerCase().includes(q) ||
        (a.label ?? '').toLowerCase().includes(q) ||
        (a.catalogNumber ?? '').toLowerCase().includes(q)
      );
    }).map((a) => this.decorateAlbum(a));

    const artists = MOCK_ARTISTS.filter((ar) => {
      if (!matchProvider(ar.provider)) return false;
      if (!q) return true;
      return (
        ar.name.toLowerCase().includes(q) ||
        ar.genres.some((g) => g.toLowerCase().includes(q))
      );
    });

    const tracks = ALL_MOCK_TRACKS.filter((t) => {
      if (!matchProvider(t.provider)) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.artistName.toLowerCase().includes(q) ||
        t.albumTitle.toLowerCase().includes(q)
      );
    }).map((t) => this.decorateTrack(t));

    const playlists = this.playlists.filter((pl) => {
      if (!matchProvider(pl.provider)) return false;
      if (!q) return true;
      return (
        pl.name.toLowerCase().includes(q) ||
        (pl.description ?? '').toLowerCase().includes(q)
      );
    });

    return { query, albums, artists, tracks, playlists };
  }

  getAlbumDetail(albumId: string): AlbumDetail {
    const base = MOCK_ALBUMS.find((a) => a.id === albumId) ?? MOCK_ALBUMS[0];
    const tracks = (TRACKS_BY_ALBUM[base.id] ?? []).map((t) => this.decorateTrack(t));
    const durationMs = tracks.reduce((sum, t) => sum + t.durationMs, 0);
    const moreByArtist = MOCK_ALBUMS.filter((a) => a.id !== base.id)
      .slice(0, 4)
      .map((a) => this.decorateAlbum(a));

    return {
      ...this.decorateAlbum(base),
      durationMs,
      tracks,
      copyright: `℗ ${base.releaseYear ?? 2000} ${base.label ?? 'Archival Press'}`,
      upc: `50216030${base.releaseYear ?? 2000}`,
      musicbrainzId: `mbid-${base.providerId}-synapse`,
      description: ALBUM_DESCRIPTIONS[base.id] ?? null,
      moreByArtist,
    };
  }

  getArtistDetail(artistId: string): ArtistDetail {
    const base = MOCK_ARTISTS.find((a) => a.id === artistId) ?? MOCK_ARTISTS[0];
    const primaryAlbums = MOCK_ALBUMS.filter((a) => a.artistId === base.id).map((a) =>
      this.decorateAlbum(a)
    );
    const firstAlbum = primaryAlbums[0] ?? this.decorateAlbum(MOCK_ALBUMS[0]);

    // Synthesize authentic split discography (Albums / EPs & Singles / Compilations)
    const epsAndSingles: AlbumSummary[] = [
      {
        ...firstAlbum,
        id: `${firstAlbum.id}:ep`,
        title: `${firstAlbum.title.split(' ')[0]} · 12" Dub Plate`,
        releaseType: 'ep',
        releaseYear: (firstAlbum.releaseYear ?? 2000) + 1,
        releaseDate: `${(firstAlbum.releaseYear ?? 2000) + 1}-04-12`,
        trackCount: 3,
        catalogNumber: `${firstAlbum.catalogNumber ?? 'SYN'}-EP`,
      },
      {
        ...firstAlbum,
        id: `${firstAlbum.id}:single`,
        title: `${(TRACKS_BY_ALBUM[firstAlbum.id]?.[0]?.title ?? 'Signal').split(' ')[0]} (7" Edit)`,
        releaseType: 'single',
        releaseYear: firstAlbum.releaseYear ?? 2000,
        releaseDate: firstAlbum.releaseDate,
        trackCount: 2,
        catalogNumber: `${firstAlbum.catalogNumber ?? 'SYN'}-7`,
      },
    ];

    const compilations: AlbumSummary[] = [
      {
        ...firstAlbum,
        id: `${firstAlbum.id}:live`,
        title: `Live at Tokyo Dome · Broadcast Archive`,
        releaseType: 'live',
        releaseYear: (firstAlbum.releaseYear ?? 2000) + 3,
        releaseDate: `${(firstAlbum.releaseYear ?? 2000) + 3}-11-02`,
        trackCount: 8,
        catalogNumber: `${firstAlbum.catalogNumber ?? 'SYN'}-ARC`,
      },
    ];

    const topTracks = ALL_MOCK_TRACKS.filter((t) => t.artistId === base.id).map((t) =>
      this.decorateTrack(t)
    );
    const relatedArtists = MOCK_ARTISTS.filter((a) => a.id !== base.id).slice(0, 4);

    return {
      ...base,
      bio: `Working across ${base.genres.join(', ')}, ${base.name} has shaped a singular body of recordings prized for their tactile atmosphere, rhythmic invention, and lasting emotional depth. Collected here in full album sequence alongside archival pressings and companion editions.`,
      albums: primaryAlbums.length > 0 ? primaryAlbums : [firstAlbum],
      epsAndSingles,
      compilations,
      topTracks: topTracks.length > 0 ? topTracks : ALL_MOCK_TRACKS.slice(0, 4),
      relatedArtists,
    };
  }

  getPlaybackState(): PlaybackSnapshot {
    return this.decorateSnapshot();
  }

  /** Simulated: restarts the current track as a 30-second clip. Plays no audio in the browser. */
  playPreview(): PlaybackSnapshot {
    const track = this.snapshot.currentTrack;
    if (!track) throw new Error('Nothing is loaded to preview.');
    if (!this.isPreviewAvailable(track)) {
      throw new Error('No 30-second preview is available for this track.');
    }
    this.previewClipTrackId = track.id;
    this.snapshot.durationMs = Math.min(30_000, track.durationMs || 30_000);
    this.snapshot.positionMs = 0;
    this.snapshot.isPlaying = true;
    this.snapshot.isBuffering = false;
    this.snapshot.error = null;
    this.ensureClock();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  async spotifyPlaybackDiagnostics(): Promise<SpotifyDiagnosticCheck[]> {
    // Let the progress state be visible; nothing is sent anywhere.
    await new Promise((r) => setTimeout(r, 900));
    if (!this.spotifyConnected) {
      return [
        { id: 'session', status: 'error', detail: 'Not signed in to Spotify (browser preview).' },
        { id: 'search', status: 'skipped', detail: 'Needs a working sign-in first.' },
        { id: 'stream', status: 'skipped', detail: 'Needs a working sign-in first.' },
      ];
    }
    return [
      {
        id: 'session',
        status: 'ok',
        detail: 'Simulated sign-in (browser preview). Nothing was sent to Spotify.',
      },
      { id: 'search', status: 'skipped', detail: 'Browser preview cannot reach Spotify search.' },
      { id: 'stream', status: 'skipped', detail: 'Browser preview cannot open a Spotify stream.' },
    ];
  }

  playTrack(track: Track, queue?: Track[] | null, startIndex?: number | null): PlaybackSnapshot {
    const decorated = this.decorateTrack(track);
    if (queue && queue.length > 0) {
      const tracks = queue.map((t) => this.decorateTrack(t));
      const idx =
        startIndex != null && startIndex >= 0 && startIndex < tracks.length
          ? startIndex
          : Math.max(0, tracks.findIndex((t) => t.id === decorated.id));
      // Replacing the queue is an edit: Undo brings the old one back.
      this.editQueue((s) => Q.replaceQueue(s, tracks, idx));
      return this.startQueued(this.snapshot.queue[this.snapshot.queueIndex] ?? decorated);
    }
    return this.startQueued(Q.playSingle(this.qs, decorated));
  }

  playAlbum(albumId: string, startIndex?: number | null): PlaybackSnapshot {
    // Handle synthetic EP/single IDs gracefully by stripping suffix
    const cleanId = albumId.replace(/:(ep|single|live)$/, '');
    const detail = this.getAlbumDetail(cleanId);
    const idx = Math.max(0, Math.min(detail.tracks.length - 1, startIndex ?? 0));
    const target = detail.tracks[idx] ?? detail.tracks[0];
    if (!target) return this.getPlaybackState();
    return this.playTrack(target, detail.tracks, idx);
  }

  togglePlayPause(): PlaybackSnapshot {
    if (!this.snapshot.currentTrack && this.snapshot.queue.length > 0) {
      this.snapshot.currentTrack = this.snapshot.queue[0];
      this.snapshot.queueIndex = 0;
      this.snapshot.durationMs = this.snapshot.currentTrack.durationMs;
    }
    this.snapshot.isPlaying = !this.snapshot.isPlaying;
    this.ensureClock();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  /** `fromEnd`: the track finished by itself, so stop when nothing follows. */
  nextTrack(fromEnd = false): PlaybackSnapshot {
    const next = Q.advance(this.qs);
    if (next) return this.startQueued(next);
    if (fromEnd) {
      this.snapshot.isPlaying = false;
      this.snapshot.positionMs = this.snapshot.durationMs;
      this.ensureClock();
      this.emitPlayback();
    }
    return this.getPlaybackState();
  }

  prevTrack(): PlaybackSnapshot {
    const prev = Q.goBack(this.qs);
    if (prev) return this.startQueued(prev);
    this.snapshot.positionMs = 0;
    this.emitPlayback();
    return this.getPlaybackState();
  }

  seekTo(positionMs: number): PlaybackSnapshot {
    this.snapshot.positionMs = Math.max(0, Math.min(this.snapshot.durationMs, Math.round(positionMs)));
    this.emitPlayback();
    return this.getPlaybackState();
  }

  setVolume(volume: number): PlaybackSnapshot {
    const v = Math.max(0, Math.min(1, volume));
    this.snapshot.volume = v;
    if (v > 0) this.snapshot.muted = false;
    this.settings.volume = v;
    this.persistSettings();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  toggleMute(): PlaybackSnapshot {
    this.snapshot.muted = !this.snapshot.muted;
    this.emitPlayback();
    return this.getPlaybackState();
  }

  toggleShuffle(): PlaybackSnapshot {
    return this.editQueue((s) => Q.setShuffle(s, !s.shuffle));
  }

  setShuffleMode(mode: ShuffleMode): PlaybackSnapshot {
    return this.editQueue((s) => Q.applyShuffleMode(s, mode));
  }

  queueReshuffle(): PlaybackSnapshot {
    return this.editQueue((s) => Q.reshuffle(s));
  }

  cycleRepeat(): PlaybackSnapshot {
    const order: RepeatMode[] = ['off', 'all', 'one'];
    const idx = order.indexOf(this.snapshot.repeatMode);
    this.snapshot.repeatMode = order[(idx + 1) % order.length];
    this.persistQueueState();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  queueAddNext(track: Track): PlaybackSnapshot {
    return this.queueAddNextMany([track]);
  }

  queueAddEnd(track: Track): PlaybackSnapshot {
    return this.queueAddEndMany([track]);
  }

  queueAddNextMany(tracks: Track[]): PlaybackSnapshot {
    const decorated = tracks.map((t) => this.decorateTrack(t));
    return this.editQueue((s) => Q.addNext(s, decorated));
  }

  queueAddEndMany(tracks: Track[]): PlaybackSnapshot {
    const decorated = tracks.map((t) => this.decorateTrack(t));
    return this.editQueue((s) => Q.addEnd(s, decorated));
  }

  queueRemove(index: number): PlaybackSnapshot {
    return this.editQueue((s) => void Q.removeAt(s, index));
  }

  queueClearPriority(): PlaybackSnapshot {
    return this.editQueue(s => {
      const count = s.playNextCount;
      for (let i = 0; i < count; i++) Q.removeAt(s, s.queueIndex + 1);
    });
  }

  queueMove(fromIndex: number, toIndex: number): PlaybackSnapshot {
    return this.editQueue((s) => void Q.moveEntry(s, fromIndex, toIndex));
  }

  queueJump(index: number): PlaybackSnapshot {
    if (index === this.snapshot.queueIndex) return this.startQueued(this.snapshot.queue[index] ?? null);
    return this.startQueued(Q.jump(this.qs, index));
  }

  queueClear(): PlaybackSnapshot {
    return this.editQueue(Q.clearQueue);
  }

  queueUndo(): PlaybackSnapshot {
    const last = this.queueUndoStack[this.queueUndoStack.length - 1];
    if (last) {
      this.queueUndoStack = this.queueUndoStack.slice(0, -1);
      Q.restoreQueue(this.qs, last);
    }
    this.snapshot.queueUndoDepth = this.queueUndoStack.length;
    this.persistQueueState();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  queueClearHistory(): PlaybackSnapshot {
    this.qs.queueHistory = [];
    this.persistQueueState();
    this.emitPlayback();
    return this.getPlaybackState();
  }

  setAudioCaptureMode(mode: AudioCaptureMode): string {
    this.settings.audioCaptureMode = mode;
    this.persistSettings();
    const labelMap: Record<AudioCaptureMode, string> = {
      auto: 'Preview Audio Engine',
      direct_pcm: 'Direct PCM',
      wasapi_process: 'WASAPI App Loopback',
      wasapi_system: 'WASAPI System Loopback',
    };
    this.snapshot.audioCaptureActive = labelMap[mode];
    this.emitPlayback();
    return this.snapshot.audioCaptureActive;
  }

  addLocalFolder(path: string): ScanReport {
    if (path && !this.localFolders.includes(path)) {
      this.localFolders.push(path);
    }
    this.scanListeners.forEach((fn) =>
      fn({ scanned: 4, total: 4, currentFile: `${path}\\04 America's Boy.flac` })
    );
    this.emitProviderStatus();
    return {
      foldersScanned: this.localFolders.length,
      tracksIndexed: TRACKS_BY_ALBUM['local:album:tenderbuttons'].length,
      albumsIndexed: 1,
      durationMs: 42,
    };
  }

  removeLocalFolder(path: string): void {
    this.localFolders = this.localFolders.filter((f) => f !== path);
    this.emitProviderStatus();
  }

  rescanLocalLibrary(): ScanReport {
    this.scanListeners.forEach((fn) =>
      fn({ scanned: 4, total: 4, currentFile: 'Tender Buttons · Scan Complete' })
    );
    this.emitProviderStatus();
    return {
      foldersScanned: this.localFolders.length,
      tracksIndexed: TRACKS_BY_ALBUM['local:album:tenderbuttons'].length,
      albumsIndexed: 1,
      durationMs: 38,
    };
  }

  getLocalAlbums(): AlbumSummary[] {
    const base = MOCK_ALBUMS.filter((a) => a.provider === 'local').map((a) => this.decorateAlbum(a));
    if (this.extraLocalTracks.length === 0) return base;
    const byId = new Map<string, AlbumSummary>(base.map((a) => [a.id, a]));
    for (const tr of this.extraLocalTracks) {
      const aid = tr.albumId ?? 'local:album:imported';
      const existing = byId.get(aid);
      if (existing) {
        existing.trackCount = (existing.trackCount ?? 0) + 1;
      } else {
        byId.set(
          aid,
          this.decorateAlbum({
            id: aid,
            provider: 'local',
            providerId: aid,
            title: tr.albumTitle,
            artistName: tr.albumArtist ?? tr.artistName,
            artistId: tr.artistId ?? null,
            artworkUrl: tr.artworkUrl ?? ART_BROADCAST,
            releaseDate: tr.releaseYear ? String(tr.releaseYear) : null,
            releaseYear: tr.releaseYear ?? null,
            releaseType: 'album',
            trackCount: 1,
            genre: null,
            label: 'LOCAL ARCHIVE',
            catalogNumber: tr.format ?? 'FLAC',
            isSaved: true,
          })
        );
      }
    }
    return Array.from(byId.values());
  }

  getLocalTracks(): Track[] {
    const base = ALL_MOCK_TRACKS.filter((t) => t.provider === 'local');
    return [...base, ...this.extraLocalTracks].map((t) => this.decorateTrack(t));
  }

  pickLocalFiles(): string[] {
    return [
      'C:\\Users\\Demo\\Music\\Archival\\01 Midnight Signal.flac',
      'C:\\Users\\Demo\\Music\\Archival\\02 Velvet Static.flac',
    ];
  }

  importLocalPaths(paths: string[], playFirst = false): LocalImportReport {
    const audioExts = new Set(['flac', 'mp3', 'wav', 'ogg', 'm4a', 'aac', 'aiff', 'aif']);
    const foldersAdded: string[] = [];
    const importedTracks: Track[] = [];
    const albumIds = new Set<string>();

    for (const rawPath of paths) {
      const cleaned = rawPath.trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/[\\/]+/).filter(Boolean);
      const lastSegment = parts[parts.length - 1] ?? 'Untitled';
      const dotIdx = lastSegment.lastIndexOf('.');
      const ext = dotIdx > 0 ? lastSegment.slice(dotIdx + 1).toLowerCase() : '';

      if (audioExts.has(ext)) {
        const stem = lastSegment.slice(0, dotIdx).replace(/^\d+[\s._-]+/, '') || lastSegment;
        const folderName = parts.length >= 2 ? parts[parts.length - 2] : 'Imported Files';
        const albumId = `local:album:preview:${folderName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        const trackId = `local:track:preview:${cleaned.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        const track: Track = {
          id: trackId,
          provider: 'local',
          providerId: trackId,
          title: stem,
          artistName: 'Local Artist',
          artistId: null,
          albumTitle: folderName,
          albumId,
          albumArtist: 'Local Artist',
          trackNumber: importedTracks.length + 1,
          discNumber: 1,
          durationMs: 214000,
          artworkUrl: ART_BROADCAST,
          publicArtworkUrl: null,
          previewUrl: null,
          streamUri: cleaned,
          isrc: null,
          releaseYear: 2025,
          explicit: false,
          bitrateKbps: ext === 'flac' || ext === 'wav' || ext === 'aiff' ? 1142 : 320,
          format: ext.toUpperCase(),
          isFavorite: false,
          isPreviewOnly: false,
        };
        if (!this.extraLocalTracks.some((t) => t.id === track.id)) {
          this.extraLocalTracks.push(track);
        }
        importedTracks.push(this.decorateTrack(track));
        albumIds.add(albumId);
      } else {
        if (!this.localFolders.includes(cleaned)) {
          this.localFolders.push(cleaned);
        }
        foldersAdded.push(cleaned);
        for (const tr of TRACKS_BY_ALBUM['local:album:tenderbuttons']) {
          if (!importedTracks.some((existing) => existing.id === tr.id)) {
            importedTracks.push(this.decorateTrack(tr));
            if (tr.albumId) albumIds.add(tr.albumId);
          }
        }
      }
    }

    if (playFirst && importedTracks.length > 0) {
      this.playTrack(importedTracks[0], importedTracks, 0);
    }

    this.emitProviderStatus();

    return {
      importedTracks,
      foldersAdded,
      tracksAdded: importedTracks.length,
      albumsFound: albumIds.size,
    };
  }

  detectMusicFolders(): DetectedMusicFolder[] {
    const norm = (p: string) => p.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    const existing = new Set(this.localFolders.map(norm));
    const defaults = [
      { path: 'C:\\Users\\Demo\\Music', label: 'Windows Music' },
      { path: 'C:\\Users\\Demo\\OneDrive\\Music', label: 'OneDrive Music' },
      { path: 'C:\\Users\\Demo\\Downloads', label: 'Downloads' },
    ];
    return defaults.map((entry) => ({
      path: entry.path,
      label: entry.label,
      alreadyAdded: existing.has(norm(entry.path)),
    }));
  }

  revealInExplorer(path: string): void {
    this.emitToast('info', `Browser preview mode: would open ${path} in File Explorer.`);
  }

  private albumAliases = new Map<string, string>();

  toggleSaveAlbum(album: AlbumSummary): SaveAlbumOutcome {
    const targetId = this.albumAliases.get(album.id) ?? album.id;
    const idx = this.savedAlbums.findIndex((a) => a.id === targetId);
    if (idx >= 0) {
      const [removed] = this.savedAlbums.splice(idx, 1);
      return { saved: false, album: removed };
    }
    // Mirror the desktop app: Discover (catalog) albums are filed as their Spotify album.
    const stored: AlbumSummary =
      album.provider === 'deezer' || album.provider === 'musicbrainz'
        ? { ...album, id: `spotify:album:preview-${album.providerId}`, provider: 'spotify', isSaved: true }
        : { ...album, isSaved: true };
    if (stored.id !== album.id) this.albumAliases.set(album.id, stored.id);
    this.savedAlbums.unshift(stored);
    return { saved: true, album: stored };
  }

  getSavedAlbumAliasIds(): string[] {
    const saved = new Set(this.savedAlbums.map((a) => a.id));
    return [...this.albumAliases].filter(([, target]) => saved.has(target)).map(([source]) => source);
  }

  getSavedAlbums(): AlbumSummary[] {
    return this.savedAlbums.map((a) => ({ ...a, isSaved: true }));
  }

  toggleFavoriteTrack(track: Track): boolean {
    if (this.favoriteTrackIds.has(track.id)) {
      this.favoriteTrackIds.delete(track.id);
      return false;
    }
    this.favoriteTrackIds.add(track.id);
    return true;
  }

  getFavoriteTracks(): Track[] {
    return ALL_MOCK_TRACKS.filter((t) => this.favoriteTrackIds.has(t.id)).map((t) => ({
      ...t,
      isFavorite: true,
    }));
  }

  getPlaylists(): Playlist[] {
    return this.playlists.map((p) => ({ ...p, tracks: p.tracks ? [...p.tracks] : undefined }));
  }

  createPlaylist(name: string, description?: string | null): Playlist {
    const now = Date.now();
    const pl: Playlist = {
      id: `local:playlist:${now}`,
      name: name.trim() || 'Untitled Playlist',
      description: description ?? null,
      artworkUrl: ART_AUTECHRE,
      provider: 'local',
      trackCount: 0,
      createdAt: now,
      updatedAt: now,
      tracks: [],
    };
    this.playlists.unshift(pl);
    return { ...pl, tracks: [] };
  }

  deletePlaylist(playlistId: string): void {
    this.playlists = this.playlists.filter((p) => p.id !== playlistId);
  }

  addTrackToPlaylist(playlistId: string, track: Track): Playlist {
    const pl = this.playlists.find((p) => p.id === playlistId);
    if (!pl) throw new Error('Playlist not found');
    pl.tracks = pl.tracks ?? [];
    if (!pl.tracks.some((t) => t.id === track.id)) {
      pl.tracks.push(this.decorateTrack(track));
      pl.trackCount = pl.tracks.length;
      pl.artworkUrl = pl.tracks[0]?.artworkUrl ?? pl.artworkUrl;
      pl.updatedAt = Date.now();
    }
    return { ...pl, tracks: [...pl.tracks] };
  }

  removeTrackFromPlaylist(playlistId: string, trackId: string): Playlist {
    const pl = this.playlists.find((p) => p.id === playlistId);
    if (!pl) throw new Error('Playlist not found');
    pl.tracks = (pl.tracks ?? []).filter((t) => t.id !== trackId);
    pl.trackCount = pl.tracks.length;
    pl.updatedAt = Date.now();
    return { ...pl, tracks: [...pl.tracks] };
  }

  renamePlaylist(playlistId: string, name: string, description?: string | null): Playlist {
    const pl = this.playlists.find((p) => p.id === playlistId);
    if (!pl) throw new Error('Playlist not found');
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Playlist name cannot be empty');
    pl.name = trimmed;
    if (description !== undefined) {
      pl.description = description;
    }
    pl.updatedAt = Date.now();
    return { ...pl, tracks: [...(pl.tracks ?? [])] };
  }

  refreshPlaylist(playlistId: string): Playlist {
    const pl = this.playlists.find((p) => p.id === playlistId);
    if (!pl) throw new Error('Playlist not found');
    pl.updatedAt = Date.now();
    return { ...pl, tracks: [...(pl.tracks ?? [])] };
  }

  getPlaylistDetail(playlistId: string): Playlist {
    const pl = this.playlists.find((p) => p.id === playlistId) ?? this.playlists[0];
    return { ...pl, tracks: [...(pl.tracks ?? [])] };
  }

  getListeningHistory(limit?: number | null): HistoryEntry[] {
    const max = limit ?? 50;
    return this.history.slice(0, max);
  }

  getLyrics(track: Track): LyricsDocument {
    return getMockLyricsForTrack(track);
  }

  getSettings(): AppSettings {
    return { ...this.settings };
  }

  saveSettings(next: AppSettings): AppSettings {
    this.settings = { ...DEFAULT_APP_SETTINGS, ...next };
    this.persistSettings();
    return { ...this.settings };
  }

  getProviderStatus(): ProviderStatus {
    return {
      spotifyConnected: this.spotifyConnected,
      spotifyUser: this.spotifyConnected ? 'synapse_preview_user' : null,
      spotifyHasWebApiKey: Boolean(this.settings.spotifyWebApiClientId),
      neteaseConnected: this.neteaseConnected,
      neteaseUser: this.neteaseConnected ? 'SYNAPSE_NCM' : null,
      lastfmConnected: this.lastfmConnected,
      lastfmUser: this.lastfmConnected ? 'synapse_scrobbler' : null,
      lastfmPendingScrobbles: this.lastfmPendingScrobbles,
      discordConnected: this.discordConnected,
      smtcActive: false,
      localTrackCount: this.getLocalTracks().length,
      localAlbumCount: this.getLocalAlbums().length,
      localFolders: [...this.localFolders],
    };
  }

  spotifyStartOauth(): string {
    this.spotifyConnected = true;
    this.emitProviderStatus();
    this.emitToast('info', 'Browser preview mode: Spotify OAuth simulated.');
    return 'Preview mode: Spotify connected';
  }

  spotifyDisconnect(): void {
    this.spotifyConnected = false;
    this.emitProviderStatus();
  }

  syncSpotifyLibrary(): SpotifySyncReport {
    this.libraryUpdatedListeners.forEach((fn) => fn());
    return { albumsSynced: 0, tracksSynced: 0, playlistsSynced: 0 };
  }

  neteaseQrInit(): NeteaseQrInit {
    const qrSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#EAE4D3"/><rect x="12" y="12" width="32" height="32" fill="#0D0F0C"/><rect x="76" y="12" width="32" height="32" fill="#0D0F0C"/><rect x="12" y="76" width="32" height="32" fill="#0D0F0C"/><rect x="52" y="52" width="16" height="16" fill="#0053FD"/><rect x="76" y="76" width="24" height="24" fill="#0D0F0C"/></svg>`;
    return {
      key: `preview-qr-${Date.now()}`,
      qrUrl: 'https://music.163.com/login?codekey=preview',
      qrSvg,
    };
  }

  neteaseQrPoll(_key: string): NeteaseQrPoll {
    return {
      code: 801,
      status: 'Waiting for QR scan (Web Preview)',
      user: null,
    };
  }

  neteaseDisconnect(): void {
    this.neteaseConnected = false;
    this.emitProviderStatus();
  }

  lastfmStartAuth(apiKey: string, apiSecret: string): LastfmAuthInit {
    this.settings.lastfmApiKey = apiKey;
    this.settings.lastfmApiSecret = apiSecret;
    this.persistSettings();
    return {
      token: `preview-lfm-${Date.now()}`,
      authUrl: 'https://www.last.fm/api/auth/',
    };
  }

  lastfmCompleteAuth(_token: string): string {
    this.lastfmConnected = true;
    this.emitProviderStatus();
    return 'synapse_scrobbler';
  }

  lastfmDisconnect(): void {
    this.lastfmCancelConnect();
    this.lastfmConnected = false;
    this.emitProviderStatus();
    this.emitLastfmAuth();
  }

  lastfmFlushScrobbles(): number {
    const flushed = this.lastfmConnected ? this.lastfmPendingScrobbles : 0;
    if (this.lastfmConnected) this.lastfmPendingScrobbles = 0;
    this.emitProviderStatus();
    return flushed;
  }

  /** Preview builds pretend Synapse ships a key unless `synapse.preview.lastfmNoBuiltin` is set. */
  private lastfmBuiltinKey(): boolean {
    try {
      return window.localStorage.getItem('synapse.preview.lastfmNoBuiltin') !== '1';
    } catch {
      return true;
    }
  }

  lastfmConnectStatus(): LastfmConnectStatus {
    const flow = this.lastfmAuth;
    const phase =
      flow && (flow.phase === 'waiting' || flow.phase === 'error')
        ? flow.phase
        : this.lastfmConnected
          ? 'connected'
          : 'idle';
    return {
      phase,
      authUrl: phase === 'waiting' ? (flow?.authUrl ?? null) : null,
      username: this.lastfmConnected ? 'synapse_scrobbler' : null,
      error: phase === 'error' ? (flow?.error ?? null) : null,
      expiresAtMs: phase === 'waiting' ? (flow?.expiresAtMs ?? null) : null,
      builtinKeyAvailable: this.lastfmBuiltinKey(),
      hasOwnKey: Boolean(this.settings.lastfmApiKey && this.settings.lastfmApiSecret),
    };
  }

  private emitLastfmAuth(): void {
    const status = this.lastfmConnectStatus();
    this.lastfmAuthListeners.forEach((fn) => fn(status));
  }

  /**
   * Simulates the one-click flow: "opens" last.fm, then approves after a few seconds.
   * An own API key of `expired` simulates Last.fm rejecting the token instead.
   */
  lastfmConnectBrowser(apiKey?: string | null, apiSecret?: string | null): LastfmConnectStatus {
    const key = apiKey?.trim() ?? '';
    const secret = apiSecret?.trim() ?? '';
    if (Boolean(key) !== Boolean(secret)) {
      throw new Error('Enter both the Last.fm API key and its shared secret');
    }
    if (key) {
      this.settings.lastfmApiKey = key;
      this.settings.lastfmApiSecret = secret;
    } else if (this.lastfmBuiltinKey()) {
      this.settings.lastfmApiKey = null;
      this.settings.lastfmApiSecret = null;
    } else if (!this.settings.lastfmApiKey || !this.settings.lastfmApiSecret) {
      throw new Error('This build of Synapse has no Last.fm API key. Add your own under "Use your own API key".');
    }
    this.persistSettings();

    if (this.lastfmAuthTimer) clearTimeout(this.lastfmAuthTimer);
    const token = `preview-lfm-${Date.now()}`;
    this.lastfmAuth = {
      phase: 'waiting',
      authUrl: `https://www.last.fm/api/auth/?api_key=preview&token=${token}`,
      expiresAtMs: Date.now() + 5 * 60 * 1000,
      builtinKeyAvailable: this.lastfmBuiltinKey(),
      hasOwnKey: Boolean(key),
    };
    const willExpire = this.settings.lastfmApiKey === 'expired';
    this.emitToast('info', 'Browser preview mode: would open last.fm to approve Synapse.');
    this.lastfmAuthTimer = setTimeout(() => {
      this.lastfmAuthTimer = null;
      if (willExpire) {
        this.lastfmAuth = { ...this.lastfmAuth!, phase: 'error', error: 'The Last.fm approval link expired. Try connecting again.' };
      } else {
        this.lastfmAuth = null;
        this.lastfmConnected = true;
        this.emitProviderStatus();
        this.emitToast('success', 'Last.fm connected as synapse_scrobbler');
      }
      this.emitLastfmAuth();
    }, willExpire ? 2500 : 4000);
    const status = this.lastfmConnectStatus();
    this.emitLastfmAuth();
    return status;
  }

  lastfmCancelConnect(): LastfmConnectStatus {
    if (this.lastfmAuthTimer) clearTimeout(this.lastfmAuthTimer);
    this.lastfmAuthTimer = null;
    this.lastfmAuth = null;
    const status = this.lastfmConnectStatus();
    this.emitLastfmAuth();
    return status;
  }

  onLastfmAuth(fn: Listener<LastfmConnectStatus>): () => void {
    this.lastfmAuthListeners.add(fn);
    return () => this.lastfmAuthListeners.delete(fn);
  }

  discordSetEnabled(enabled: boolean): boolean {
    this.settings.discordRpcEnabled = enabled;
    this.discordConnected = enabled;
    this.persistSettings();
    this.emitProviderStatus();
    return enabled;
  }
}

let previewInstance: BrowserPreviewBackend | null = null;
function getPreview(): BrowserPreviewBackend {
  if (!previewInstance) {
    previewInstance = new BrowserPreviewBackend();
  }
  return previewInstance;
}

// Local settings cache for clean partial patching across themeStore & visualizerStore
let cachedSettings: AppSettings | null = null;
const settingsSyncListeners = new Set<(settings: AppSettings) => void>();

export function onSettingsChanged(listener: (settings: AppSettings) => void): () => void {
  settingsSyncListeners.add(listener);
  return () => settingsSyncListeners.delete(listener);
}

function updateSettingsCache(settings: AppSettings): AppSettings {
  cachedSettings = { ...settings };
  settingsSyncListeners.forEach((fn) => fn(cachedSettings!));
  return cachedSettings;
}

// ============================================================================
// WINDOW & OS CONTROLS
// ============================================================================

export async function windowMinimize(): Promise<void> {
  if (!isTauriRuntime()) return;
  await getCurrentWindow().minimize();
}

export async function windowToggleMaximize(): Promise<void> {
  if (!isTauriRuntime()) return;
  await withWindowVeil(() => getCurrentWindow().toggleMaximize());
}

export async function windowIsMaximized(): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return getCurrentWindow().isMaximized();
}

export async function windowClose(): Promise<void> {
  if (!isTauriRuntime()) return;
  await getCurrentWindow().close();
}

export async function windowStartDrag(): Promise<void> {
  if (!isTauriRuntime()) return;
  await getCurrentWindow().startDragging();
}

export async function windowIsFullscreen(): Promise<boolean> {
  if (isTauriRuntime()) {
    try {
      return await getCurrentWindow().isFullscreen();
    } catch {
      return false;
    }
  }
  return typeof document !== 'undefined' && Boolean(document.fullscreenElement);
}

export async function windowSetFullscreen(fullscreen: boolean): Promise<void> {
  if (isTauriRuntime()) {
    const win = getCurrentWindow();
    if ((await win.isFullscreen().catch(() => !fullscreen)) === fullscreen) return;
    await withWindowVeil(() => win.setFullscreen(fullscreen));
    return;
  }
  if (typeof document !== 'undefined') {
    try {
      if (fullscreen && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen?.();
      } else if (!fullscreen && document.fullscreenElement) {
        await document.exitFullscreen?.();
      }
    } catch {
      // Headless / browser fullscreen permissions may deny silently
    }
  }
}

export async function windowToggleFullscreen(): Promise<boolean> {
  const cur = await windowIsFullscreen();
  const next = !cur;
  await windowSetFullscreen(next);
  return next;
}

export async function pickFolderDialog(): Promise<string | null> {
  if (isTauriRuntime()) {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: 'Select Local Music Folder — SYNAPSE',
    });
    return typeof selected === 'string' ? selected : null;
  }
  return 'D:\\Music\\New_Pressings';
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await openUrl(url);
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

// ============================================================================
// SPOTIFY HOME PREVIEW MOCK ("From your Spotify" shelves, browser preview only)
// ============================================================================

function previewSpotifyHome(): SpotifyHomePayload {
  const now = Date.now();
  const mix = (
    id: string,
    name: string,
    description: string,
    art: Parameters<typeof makeSleeveSvg>[0]
  ): SpotifyHomeItem => ({
    kind: 'playlist',
    playlist: {
      id: `spotify:playlist:${id}`,
      name,
      description,
      artworkUrl: makeSleeveSvg(art),
      provider: 'spotify',
      trackCount: 50,
      createdAt: now,
      updatedAt: now,
    },
  });
  const album = (idx: number): SpotifyHomeItem => ({
    kind: 'album',
    album: MOCK_ALBUMS[idx % MOCK_ALBUMS.length],
  });
  const artist = (idx: number): SpotifyHomeItem => ({
    kind: 'artist',
    artist: MOCK_ARTISTS[idx % MOCK_ARTISTS.length],
  });
  return {
    greeting: 'Good evening',
    fetchedAt: Math.floor(now / 1000),
    shelves: [
      {
        id: 'preview:made-for-you',
        title: 'Made For You',
        subtitle: null,
        items: [
          mix('dm1', 'Daily Mix 1', 'Autechre, Boards of Canada, Aphex Twin and more', {
            bg: '#13201A', inkA: '#1ED760', inkB: '#C8FF00', inkC: '#EAE4D3',
            code: 'MIX-01', motif: 'orbit', titleTag: 'DAILY MIX 1',
          }),
          mix('dm2', 'Daily Mix 2', 'Nujabes, Ryuichi Sakamoto, Faye Wong and more', {
            bg: '#1E1424', inkA: '#E2A84B', inkB: '#D96BFF', inkC: '#F2E8D5',
            code: 'MIX-02', motif: 'rings', titleTag: 'DAILY MIX 2',
          }),
          mix('dw', 'Discover Weekly', 'Your weekly mixtape of fresh music. Enjoy new music and deep cuts picked for you.', {
            bg: '#0E1B33', inkA: '#4D7CFE', inkB: '#9EE7FF', inkC: '#EAE4D3',
            code: 'DW-50', motif: 'strata', titleTag: 'DISCOVER WEEKLY',
          }),
          mix('rr', 'Release Radar', 'Catch all the latest music from artists you follow.', {
            bg: '#2A1410', inkA: '#FF6A3D', inkB: '#FFD166', inkC: '#F2E8D5',
            code: 'RR-30', motif: 'prism', titleTag: 'RELEASE RADAR',
          }),
          mix('ot', 'On Repeat', 'Songs you love right now', {
            bg: '#101010', inkA: '#C8FF00', inkB: '#0053FD', inkC: '#EAE4D3',
            code: 'OR-30', motif: 'grid', titleTag: 'ON REPEAT',
          }),
        ],
      },
      {
        id: 'preview:recently-played',
        title: 'Recently played',
        subtitle: null,
        items: [album(2), artist(0), album(0), album(5), artist(3), album(1)],
      },
      {
        id: 'preview:recommended-today',
        title: 'Recommended for today',
        subtitle: 'Inspired by your recent activity',
        items: [album(3), album(4), album(6), album(7), album(1), album(2), album(0)],
      },
      {
        id: 'preview:your-top-mixes',
        title: 'Your top mixes',
        subtitle: null,
        items: [artist(1), artist(2), artist(4), artist(5), artist(0)],
      },
      {
        id: 'preview:jump-back-in',
        title: 'Jump back in',
        subtitle: null,
        items: [album(7), album(6), album(5), album(4)],
      },
    ],
  };
}

// ============================================================================
// UNIFIED IPC BRIDGE
// ============================================================================

export const bridge = {
  isTauriRuntime,

  // Discovery & Catalog
  async discoverHome(): Promise<DiscoverPayload> {
    if (isTauriRuntime()) return invoke<DiscoverPayload>('discover_home');
    return getPreview().discoverHome();
  },

  /**
   * Personalized Spotify Home shelves (Made For You, Recently played, ...). Resolves `null` when
   * Spotify isn't connected; rejects when the Pathfinder call fails (callers just hide the section).
   */
  async spotifyHome(refresh = false): Promise<SpotifyHomePayload | null> {
    let timeZone: string | null = null;
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
    } catch {
      timeZone = null;
    }
    if (isTauriRuntime()) {
      return invoke<SpotifyHomePayload | null>('spotify_home', { timeZone, refresh });
    }
    await new Promise((r) => setTimeout(r, 900));
    return previewSpotifyHome();
  },

  async searchCatalog(query: string, providerFilter?: string | null): Promise<SearchResults> {
    if (isTauriRuntime()) {
      return invoke<SearchResults>('search_catalog', {
        query,
        providerFilter: providerFilter ?? null,
      });
    }
    return getPreview().searchCatalog(query, providerFilter);
  },

  async getAlbumDetail(albumId: string): Promise<AlbumDetail> {
    if (isTauriRuntime()) return invoke<AlbumDetail>('get_album_detail', { albumId });
    return getPreview().getAlbumDetail(albumId);
  },

  async getArtistDetail(artistId: string): Promise<ArtistDetail> {
    if (isTauriRuntime()) return invoke<ArtistDetail>('get_artist_detail', { artistId });
    return getPreview().getArtistDetail(artistId);
  },

  // Playback & Queue
  async getPlaybackState(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('get_playback_state');
    return getPreview().getPlaybackState();
  },

  async playTrack(
    track: Track,
    queue?: Track[] | null,
    startIndex?: number | null,
    positionMs = 0
  ): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) {
      return invoke<PlaybackSnapshot>('play_track', {
        track,
        queue: queue ?? null,
        startIndex: startIndex ?? null,
        positionMs: Math.max(0, Math.round(positionMs)),
      });
    }
    const snap = getPreview().playTrack(track, queue, startIndex);
    return positionMs > 0 ? getPreview().seekTo(positionMs) : snap;
  },

  async playAlbum(albumId: string, startIndex?: number | null): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) {
      return invoke<PlaybackSnapshot>('play_album', {
        albumId,
        startIndex: startIndex ?? null,
      });
    }
    return getPreview().playAlbum(albumId, startIndex);
  },

  /** Explicitly play the current track's 30-second preview clip (after a full-track failure). */
  async playPreview(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('play_preview');
    return getPreview().playPreview();
  },

  async preloadTrack(trackUri: string): Promise<void> {
    if (!trackUri) return;
    if (isTauriRuntime()) {
      try {
        await invoke<void>('preload_track', { trackUri });
      } catch {
        // Speculative preload optimization — silently ignore errors
      }
      return;
    }
    return Promise.resolve();
  },

  async togglePlayPause(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('toggle_play_pause');
    return getPreview().togglePlayPause();
  },

  async nextTrack(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('next_track');
    return getPreview().nextTrack();
  },

  async prevTrack(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('prev_track');
    return getPreview().prevTrack();
  },

  async seekTo(positionMs: number): Promise<PlaybackSnapshot> {
    const pos = Math.max(0, Math.round(positionMs));
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('seek_to', { positionMs: pos });
    return getPreview().seekTo(pos);
  },

  async setVolume(volume: number): Promise<PlaybackSnapshot> {
    const vol = Math.max(0, Math.min(1, volume));
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('set_volume', { volume: vol });
    return getPreview().setVolume(vol);
  },

  async toggleMute(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('toggle_mute');
    return getPreview().toggleMute();
  },

  async toggleShuffle(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('toggle_shuffle');
    return getPreview().toggleShuffle();
  },

  async cycleRepeat(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('cycle_repeat');
    return getPreview().cycleRepeat();
  },

  async queueAddNext(track: Track): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_next', { track });
    return getPreview().queueAddNext(track);
  },

  async queueAddEnd(track: Track): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_end', { track });
    return getPreview().queueAddEnd(track);
  },

  async queueRemove(index: number): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_remove', { index });
    return getPreview().queueRemove(index);
  },

  async queueMove(fromIndex: number, toIndex: number): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) {
      return invoke<PlaybackSnapshot>('queue_move', { fromIndex, toIndex });
    }
    return getPreview().queueMove(fromIndex, toIndex);
  },

  async queueJump(index: number): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_jump', { index });
    return getPreview().queueJump(index);
  },

  async queueClear(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_clear');
    return getPreview().queueClear();
  },

  /** Play Next for several tracks (an album, a selection), kept in the given order. */
  async queueAddNextMany(tracks: Track[]): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_next_many', { tracks });
    return getPreview().queueAddNextMany(tracks);
  },

  async queueAddEndMany(tracks: Track[]): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_add_end_many', { tracks });
    return getPreview().queueAddEndMany(tracks);
  },

  /** Reverts the last queue edit (add, remove, move, clear, replace, shuffle). */
  async queueClearPriority(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_clear_priority');
    return getPreview().queueClearPriority();
  },

  async queueUndo(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_undo');
    return getPreview().queueUndo();
  },

  async setShuffleMode(mode: ShuffleMode): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('set_shuffle_mode', { mode });
    return getPreview().setShuffleMode(mode);
  },

  /** New random order for everything after the current track (shuffle on only). */
  async queueReshuffle(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_reshuffle');
    return getPreview().queueReshuffle();
  },

  async queueClearHistory(): Promise<PlaybackSnapshot> {
    if (isTauriRuntime()) return invoke<PlaybackSnapshot>('queue_clear_history');
    return getPreview().queueClearHistory();
  },

  // Audio DSP Capture Mode
  async setAudioCaptureMode(mode: AudioCaptureMode): Promise<string> {
    if (isTauriRuntime()) return invoke<string>('set_audio_capture_mode', { mode });
    return getPreview().setAudioCaptureMode(mode);
  },

  // Local Library, Favorites, Playlists & History
  async addLocalFolder(path: string): Promise<ScanReport> {
    if (isTauriRuntime()) return invoke<ScanReport>('add_local_folder', { path });
    return getPreview().addLocalFolder(path);
  },

  async removeLocalFolder(path: string): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('remove_local_folder', { path });
    return getPreview().removeLocalFolder(path);
  },

  async rescanLocalLibrary(): Promise<ScanReport> {
    if (isTauriRuntime()) return invoke<ScanReport>('rescan_local_library');
    return getPreview().rescanLocalLibrary();
  },

  async getLocalAlbums(): Promise<AlbumSummary[]> {
    if (isTauriRuntime()) return invoke<AlbumSummary[]>('get_local_albums');
    return getPreview().getLocalAlbums();
  },

  async getLocalTracks(): Promise<Track[]> {
    if (isTauriRuntime()) return invoke<Track[]>('get_local_tracks');
    return getPreview().getLocalTracks();
  },

  async pickLocalFiles(): Promise<string[]> {
    if (isTauriRuntime()) return invoke<string[]>('pick_local_files');
    return getPreview().pickLocalFiles();
  },

  async importLocalPaths(paths: string[], playFirst?: boolean): Promise<LocalImportReport> {
    const autoPlay = Boolean(playFirst);
    if (isTauriRuntime()) {
      return invoke<LocalImportReport>('import_local_paths', {
        paths,
        playFirst: autoPlay,
      });
    }
    return getPreview().importLocalPaths(paths, autoPlay);
  },

  async detectMusicFolders(): Promise<DetectedMusicFolder[]> {
    if (isTauriRuntime()) return invoke<DetectedMusicFolder[]>('detect_music_folders');
    return getPreview().detectMusicFolders();
  },

  async revealInExplorer(path: string): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('reveal_in_explorer', { path });
    return getPreview().revealInExplorer(path);
  },

  /** Saves or removes an album. Discover albums are saved as their Spotify album when matched. */
  async toggleSaveAlbum(album: AlbumSummary): Promise<SaveAlbumOutcome> {
    if (isTauriRuntime()) return invoke<SaveAlbumOutcome>('toggle_save_album', { album });
    return getPreview().toggleSaveAlbum(album);
  },

  /** Whether finished Spotify plays are reported to the account's listening history. */
  async getSpotifyReportPlays(): Promise<boolean> {
    if (isTauriRuntime()) return invoke<boolean>('get_spotify_report_plays');
    return localStorage.getItem('synapse_preview_report_plays') !== '0';
  },

  async setSpotifyReportPlays(enabled: boolean): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('set_spotify_report_plays', { enabled });
    localStorage.setItem('synapse_preview_report_plays', enabled ? '1' : '0');
  },

  /** Discover album ids whose Spotify counterpart is saved (so their cards read as saved). */
  async getSavedAlbumAliasIds(): Promise<string[]> {
    if (isTauriRuntime()) return invoke<string[]>('get_saved_album_alias_ids');
    return getPreview().getSavedAlbumAliasIds();
  },

  async getSavedAlbums(): Promise<AlbumSummary[]> {
    if (isTauriRuntime()) return invoke<AlbumSummary[]>('get_saved_albums');
    return getPreview().getSavedAlbums();
  },

  async toggleFavoriteTrack(track: Track): Promise<boolean> {
    if (isTauriRuntime()) return invoke<boolean>('toggle_favorite_track', { track });
    return getPreview().toggleFavoriteTrack(track);
  },

  async getFavoriteTracks(): Promise<Track[]> {
    if (isTauriRuntime()) return invoke<Track[]>('get_favorite_tracks');
    return getPreview().getFavoriteTracks();
  },

  async getPlaylists(): Promise<Playlist[]> {
    if (isTauriRuntime()) return invoke<Playlist[]>('get_playlists');
    return getPreview().getPlaylists();
  },

  async createPlaylist(name: string, description?: string | null): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('create_playlist', {
        name,
        description: description ?? null,
      });
    }
    return getPreview().createPlaylist(name, description);
  },

  async deletePlaylist(playlistId: string): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('delete_playlist', { playlistId });
    return getPreview().deletePlaylist(playlistId);
  },

  async addTrackToPlaylist(playlistId: string, track: Track): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('add_track_to_playlist', { playlistId, track });
    }
    return getPreview().addTrackToPlaylist(playlistId, track);
  },

  async removeTrackFromPlaylist(playlistId: string, trackId: string): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('remove_track_from_playlist', { playlistId, trackId });
    }
    return getPreview().removeTrackFromPlaylist(playlistId, trackId);
  },

  async renamePlaylist(
    playlistId: string,
    name: string,
    description?: string | null
  ): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('rename_playlist', {
        playlistId,
        name,
        description: description ?? null,
      });
    }
    return getPreview().renamePlaylist(playlistId, name, description);
  },

  async refreshPlaylist(playlistId: string): Promise<Playlist> {
    if (isTauriRuntime()) {
      return invoke<Playlist>('refresh_playlist', { playlistId });
    }
    return getPreview().refreshPlaylist(playlistId);
  },

  async getPlaylistDetail(playlistId: string): Promise<Playlist> {
    if (isTauriRuntime()) return invoke<Playlist>('get_playlist_detail', { playlistId });
    return getPreview().getPlaylistDetail(playlistId);
  },

  async getListeningHistory(limit?: number | null): Promise<HistoryEntry[]> {
    if (isTauriRuntime()) {
      return invoke<HistoryEntry[]>('get_listening_history', { limit: limit ?? null });
    }
    return getPreview().getListeningHistory(limit);
  },

  // Lyrics
  async getLyrics(track: Track): Promise<LyricsDocument> {
    if (isTauriRuntime()) return invoke<LyricsDocument>('get_lyrics', { track });
    return getPreview().getLyrics(track);
  },

  /** Machine-translates lyric lines into `target` (e.g. "en"); one entry per line, null where none. */
  async translateLyrics(
    trackId: string,
    lines: string[],
    target: string
  ): Promise<{ lines: (string | null)[]; sourceLanguage: string | null }> {
    if (isTauriRuntime()) return invoke('translate_lyrics', { trackId, lines, target });
    // Browser preview has no translator: tag non-Latin lines so the UI path is visible.
    return {
      lines: lines.map((l) => (/[^\u0000-\u024f\s\p{P}]/u.test(l) ? `[${target}] ${l}` : null)),
      sourceLanguage: null,
    };
  },

  // Settings & Provider Auth
  async getSettings(): Promise<AppSettings> {
    const res = isTauriRuntime()
      ? await invoke<AppSettings>('get_settings')
      : getPreview().getSettings();
    return updateSettingsCache({ ...DEFAULT_APP_SETTINGS, ...res });
  },

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    const res = isTauriRuntime()
      ? await invoke<AppSettings>('save_settings', { settings })
      : getPreview().saveSettings(settings);
    return updateSettingsCache({ ...DEFAULT_APP_SETTINGS, ...res });
  },

  async patchSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    const base = cachedSettings ?? (await this.getSettings());
    const merged: AppSettings = { ...base, ...patch };
    return this.saveSettings(merged);
  },

  async getProviderStatus(): Promise<ProviderStatus> {
    if (isTauriRuntime()) return invoke<ProviderStatus>('get_provider_status');
    return getPreview().getProviderStatus();
  },

  async spotifyStartOauth(): Promise<string> {
    if (isTauriRuntime()) return invoke<string>('spotify_start_oauth');
    return getPreview().spotifyStartOauth();
  },

  async spotifyDisconnect(): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('spotify_disconnect');
    return getPreview().spotifyDisconnect();
  },

  async syncSpotifyLibrary(): Promise<SpotifySyncReport> {
    if (isTauriRuntime()) return invoke<SpotifySyncReport>('sync_spotify_library');
    return getPreview().syncSpotifyLibrary();
  },

  /** Checks Spotify sign-in, search and stream access. Plays nothing; returns no credentials. */
  async spotifyPlaybackDiagnostics(): Promise<SpotifyDiagnosticCheck[]> {
    const raw = isTauriRuntime()
      ? await invoke<unknown>('spotify_playback_diagnostics')
      : await getPreview().spotifyPlaybackDiagnostics();
    return normalizeDiagnostics(raw);
  },

  async neteaseQrInit(): Promise<NeteaseQrInit> {
    if (isTauriRuntime()) return invoke<NeteaseQrInit>('netease_qr_init');
    return getPreview().neteaseQrInit();
  },

  async neteaseQrPoll(key: string): Promise<NeteaseQrPoll> {
    if (isTauriRuntime()) return invoke<NeteaseQrPoll>('netease_qr_poll', { key });
    return getPreview().neteaseQrPoll(key);
  },

  async neteaseDisconnect(): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('netease_disconnect');
    return getPreview().neteaseDisconnect();
  },

  async lastfmStartAuth(apiKey: string, apiSecret: string): Promise<LastfmAuthInit> {
    if (isTauriRuntime()) {
      return invoke<LastfmAuthInit>('lastfm_start_auth', { apiKey, apiSecret });
    }
    return getPreview().lastfmStartAuth(apiKey, apiSecret);
  },

  async lastfmCompleteAuth(token: string): Promise<string> {
    if (isTauriRuntime()) return invoke<string>('lastfm_complete_auth', { token });
    return getPreview().lastfmCompleteAuth(token);
  },

  /** One-click connect: opens last.fm in the browser and waits for approval in the background. */
  async lastfmConnectBrowser(apiKey?: string | null, apiSecret?: string | null): Promise<LastfmConnectStatus> {
    if (isTauriRuntime()) {
      return invoke<LastfmConnectStatus>('lastfm_connect_browser', {
        apiKey: apiKey ?? null,
        apiSecret: apiSecret ?? null,
      });
    }
    return getPreview().lastfmConnectBrowser(apiKey, apiSecret);
  },

  async lastfmCancelConnect(): Promise<LastfmConnectStatus> {
    if (isTauriRuntime()) return invoke<LastfmConnectStatus>('lastfm_cancel_connect');
    return getPreview().lastfmCancelConnect();
  },

  async lastfmConnectStatus(): Promise<LastfmConnectStatus> {
    if (isTauriRuntime()) return invoke<LastfmConnectStatus>('lastfm_connect_status');
    return getPreview().lastfmConnectStatus();
  },

  async onLastfmAuth(handler: (status: LastfmConnectStatus) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<LastfmConnectStatus>('synapse://lastfm-auth', (ev) => handler(ev.payload));
    }
    return getPreview().onLastfmAuth(handler);
  },

  async lastfmDisconnect(): Promise<void> {
    if (isTauriRuntime()) return invoke<void>('lastfm_disconnect');
    return getPreview().lastfmDisconnect();
  },

  async lastfmFlushScrobbles(): Promise<number> {
    if (isTauriRuntime()) return invoke<number>('lastfm_flush_scrobbles');
    return getPreview().lastfmFlushScrobbles();
  },

  async discordSetEnabled(enabled: boolean): Promise<boolean> {
    if (isTauriRuntime()) return invoke<boolean>('discord_set_enabled', { enabled });
    return getPreview().discordSetEnabled(enabled);
  },

  // Events (Backend -> Frontend)
  async onPlaybackState(handler: (snapshot: PlaybackSnapshot) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<PlaybackSnapshot>('synapse://playback-state', (ev) => handler(ev.payload));
    }
    return getPreview().onPlaybackState(handler);
  },

  async onScanProgress(handler: (progress: ScanProgressEvent) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<ScanProgressEvent>('synapse://scan-progress', (ev) => handler(ev.payload));
    }
    return getPreview().onScanProgress(handler);
  },

  async onProviderStatus(handler: (status: ProviderStatus) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<ProviderStatus>('synapse://provider-status', (ev) => handler(ev.payload));
    }
    return getPreview().onProviderStatus(handler);
  },

  async onToast(handler: (toast: ToastEvent) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<ToastEvent>('synapse://toast', (ev) => handler(ev.payload));
    }
    return getPreview().onToast(handler);
  },

  async onLibraryUpdated(cb: () => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen('synapse://library-updated', () => cb());
    }
    return getPreview().onLibraryUpdated(cb);
  },

  async onLyricsUpdated(handler: (doc: LyricsDocument) => void): Promise<() => void> {
    if (isTauriRuntime()) {
      return listen<LyricsDocument>('synapse://lyrics-updated', (ev) => handler(ev.payload));
    }
    return () => {};
  },

  async onFileDrop(handlers: {
    onHover: (active: boolean) => void;
    onDrop: (paths: string[]) => void;
  }): Promise<() => void> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === 'enter' || payload.type === 'over') {
        handlers.onHover(true);
      } else if (payload.type === 'drop') {
        handlers.onHover(false);
        if (payload.paths && payload.paths.length > 0) {
          handlers.onDrop(payload.paths);
        }
      } else if (payload.type === 'leave') {
        handlers.onHover(false);
      }
    });
  },

  // Window & OS helpers
  windowMinimize,
  windowToggleMaximize,
  windowIsMaximized,
  windowClose,
  windowStartDrag,
  windowIsFullscreen,
  windowSetFullscreen,
  windowToggleFullscreen,
  pickFolderDialog,
  openExternalUrl,
};

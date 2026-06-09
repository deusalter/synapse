# SYNAPSE Technical Research Report 01: Music Ecosystem, Playback Providers & Folia Major Assessment

**Date:** December 2026  
**Target Platform:** Windows 10/11 Desktop (Rust / Tauri v2 vs. Electron)  
**Scope:** Competitive analysis of Folia Major; standalone Spotify Premium playback (`librespot` vs. Web Playback SDK vs. Spotify Connect) under 2024–2026 Spotify API lockdowns; NetEase Cloud Music, Local Audio Library, and unauthenticated album-first discovery APIs; Lyrics, Discord Rich Presence, Last.fm Scrobbling, and Windows SMTC.

---

## Executive Summary & Core Architectural Verdict

1. **Do NOT fork Folia Major (`chthollyphile/folia-major`).** Folia Major is licensed under **AGPL-3.0**, built on **Electron + React + Node.js ≥24**, and suffers from album/artist library-navigation weaknesses and native addon distribution fragility (`librespot_addon.node`). Build SYNAPSE independently as a clean-room **Rust + Tauri v2** application while adopting Folia's best UX concepts (typography-driven fullscreen lyric modes, mood/palette theming, and multi-format synced lyrics).
2. **Use embedded native `librespot` (`v0.8.0+`) in Rust for standalone Spotify Premium playback.** Spotify's Web Playback SDK requires Google Widevine DRM, which is broken/fragile in WebView2/Tauri, forces a custom `castLabs/electron-releases` fork in Electron, and **blocks real-time PCM audio tapping** due to EME encryption. Even Folia Major (an Electron app) abandoned the Web Playback SDK in favor of `librespot`. Native `librespot` provides standalone 320 kbps playback without opening the official Spotify app AND exposes raw `f64` PCM samples via a custom `Sink` trait for 60 FPS FFT/shader visualization.
3. **Design around Spotify's 2024–2026 Web API lockdowns.** As of February–March 2026, Spotify Development Mode requires an active Premium developer account, caps apps at **5 allowlisted test users**, caps `/v1/search` at **10 results**, and has removed `/v1/audio-features`, `/v1/audio-analysis`, `/v1/recommendations`, `/v1/artists/{id}/related-artists`, `/v1/browse/new-releases`, `/v1/artists/{id}/top-tracks`, and bulk `GET /albums` / `GET /artists`. Extended Quota Mode requires a registered business with ≥250,000 MAU. Therefore, SYNAPSE must **decouple catalog discovery from Spotify Web API**: use **Deezer Public API + MusicBrainz + Cover Art Archive + iTunes Search API** (all zero-API-key) for rich album-first discovery, use **`librespot-oauth` + `librespot-metadata`** for Spotify playback/core metadata, and offer optional **Bring-Your-Own Client ID** for Spotify Web API playlist/library sync.
4. **Ship a zero-login Local Audio Engine on Day One.** A unified Rust PCM pipeline built on **`symphonia` `v0.6.1` + `cpal` `v0.18.2` + `lofty` `v0.26.0`** ensures SYNAPSE works immediately out-of-the-box with zero logins, supports FLAC/MP3/WAV/OGG/M4A/Opus, and shares a single lock-free PCM ring buffer with `librespot` and NetEase streams for universal real-time audio visualization.

---

## 1. Folia Major (`chthollyphile/folia-major`) Analysis

### 1.1 Overview & Repository Profile
* **Project:** Folia / Folia Major (Chinese title: *辞曲新境*)
* **Repository:** `https://github.com/chthollyphile/folia-major`
* **License:** **GNU Affero General Public License v3.0 (AGPL-3.0)** — strong network copyleft. Any derivative work or fork must also be licensed under AGPL-3.0, including server/proxy components.
* **Tech Stack:**
  * **Runtime / Languages:** TypeScript / JavaScript, requiring **Node.js ≥ 24** for build/web runtime.
  * **Frontend:** React, Vite, Tailwind CSS, Framer Motion, `i18next`.
  * **Local Persistence:** Dexie (IndexedDB wrapper).
  * **Desktop Shell:** Electron (Windows, macOS, Linux).
  * **Web / Deployment:** Node.js / Vercel / Cloudflare serverless proxies for PWA deployment.

### 1.2 Features, Integrations & Visual UX
* **Core Differentiator — Fullscreen Lyrics & Visuals:** Folia's defining strength is its curated collection of animated, typography-centric fullscreen lyric stages (e.g., *Fume, Luminous, Mindscape, Partita, Cappella, Tilt, Diorama, Pendolo*, *Mist Letter*, *Town Scene*, and *Smart Beat*) paired with dynamic/AI-assisted mood and color palette extraction from album art and lyric sentiment.
* **Multi-Source Aggregation:** Supports Local files, Navidrome/Subsonic, NetEase Cloud Music (via `NeteaseCloudMusicApiEnhanced`), QQ Music, and Kugou Music across web/desktop, plus **desktop-only** support for Spotify (Premium required), YouTube Music, Bodian Music, and Qishui Music.
* **Spotify Integration Architecture:** Notably, Folia Major does **not** use the Spotify Web Playback SDK. On desktop, it compiles and bundles a native N-API Rust addon (**`librespot_addon.node`**) wrapping `librespot` to stream audio up to 320 kbps directly inside Electron.
* **Multi-Format Lyrics:** Supports `.lrc`, `.vtt`, `.qrc`, and `.yrc` synchronized lyrics with automatic cover art/lyric matching.

### 1.3 Known Limitations (Especially Album Discovery & Navigation)
* **Album/Artist Cross-Navigation Regressions (`module: library-ui`):** Navigating from a track or playlist directly into its parent album view (particularly on Navidrome/external backends) has suffered from state-passing bugs where secondary metadata—album artists, release years, descriptions—fails to render unless opened via the top-level Album List.
* **Weak Album-First Library Hierarchy:** Because engineering effort is concentrated on fullscreen lyric canvases and visual themes, deep library management (strict embedded ID3/Vorbis sort tags, multi-disc grouping, `Album Artist` vs. `Contributing Artist` separation, and curated discography browsing) lags behind dedicated album-oriented players.
* **Electron + Native Addon Fragility:** Bundling prebuilt `librespot_addon.node` binaries inside Electron across OS/CPU targets causes platform breakage (e.g., missing addon binaries on specific architectures) and carries Electron's RAM/bundle overhead alongside a Node.js ≥24 dependency.

### 1.4 Strategic Verdict: Fork vs. Learn vs. Build Independently

| Criterion | Fork Folia Major | Build SYNAPSE Independently (Rust + Tauri v2) |
| :--- | :--- | :--- |
| **Licensing** | Locked to **AGPL-3.0** | Full license freedom (MIT / Apache-2.0 / proprietary) |
| **Audio & PCM Visualizer** | Split across Electron WebAudio + N-API `librespot_addon.node` | **Single native Rust PCM audio engine** (Local + `librespot` + NetEase) feeding lock-free FFT directly |
| **Album-First Discovery** | Retrofitting onto a lyrics-first React/IndexedDB UI | Architected ground-up around Albums, Release Groups, Discographies & SQLite cache |
| **Memory & Startup Footprint** | Heavy (Chromium + Node.js runtime) | Lightweight (Tauri v2 WebView2 + native Rust backend) |
| **What to Adopt from Folia** | — | Fullscreen animated lyric presets, artwork-driven dynamic color themes, `.yrc`/`.lrc`/`.ttml` multi-layer lyrics, and the validation of `librespot` for standalone Spotify |

**Recommendation:** **Build independently.** Treat Folia Major strictly as UX inspiration for fullscreen stage choreography and multi-format lyric rendering; do not copy AGPL-3.0 code.

---

## 2. Standalone Spotify Premium Playback in 2025/2026

### 2.1 `librespot` Ecosystem (`v0.8.0+`)
`librespot` is the de facto standard open-source Rust client library implementing Spotify's native binary/HTTP streaming protocols (requires a **Spotify Premium** account).

* **Latest Stable Version:** **`v0.8.0`** on crates.io (with `v0.9` in active development).
* **Core Modular Crates:**
  * `librespot-core`: Session management, `login5` token exchange, audio key fetching, `spclient`, and **`SpotifyUri`** (breaking change in `v0.8.0`: `SpotifyUri` enum replaced the legacy `SpotifyId` across player and metadata APIs).
  * `librespot-oauth`: First-class in `v0.8.0` after Spotify deprecated legacy username/password logins. Implements **OAuth 2.0 Authorization Code flow with PKCE (`S256`)** via an embedded loopback HTTP listener (`http://127.0.0.1:8898/login`). Uses Spotify's built-in desktop/public client ID (`65b708073fc0480ea92a077233ca87bd`) requesting the `"streaming"` scope—meaning **users do not need to create a Spotify Developer App just to log in and stream audio**.
  * `librespot-playback`: `Player`, audio decoding (Ogg Vorbis up to 320 kbps), volume/normalisation, and pluggable `audio_backend::Sink`.
  * `librespot-connect` & `librespot-discovery`: Full Spotify Connect receiver & Zeroconf/mDNS LAN discovery (allows authenticating by simply selecting "SYNAPSE" in the user's phone/official Spotify app, caching reusable credentials locally).
  * `librespot-metadata`: Fetches track, album, artist, episode, and cover-art metadata directly over Spotify's internal `spclient` using `SpotifyUri`, bypassing many Spotify Web API Development Mode quotas.

#### Real-Time Audio Visualization via Custom PCM Sink Tapping
`librespot-playback` exposes the `Open` and `Sink` traits. Decoded audio arrives in `Sink::write` as `AudioPacket::Samples(Vec<f64>)` (normalized interleaved 64-bit floating-point PCM) alongside a `Converter`:

```rust
use librespot_playback::audio_backend::{Open, Sink, SinkResult};
use librespot_playback::config::AudioFormat;
use librespot_playback::convert::Converter;
use librespot_playback::decoder::AudioPacket;
use librespot_core::SpotifyUri;

pub struct SynapseTapSink {
    // Inner CPAL output stream + lock-free ring buffer producer for FFT visualizer
}

impl Sink for SynapseTapSink {
    fn start(&mut self) -> SinkResult<()> { /* start cpal stream */ Ok(()) }
    fn stop(&mut self) -> SinkResult<()> { /* pause/flush cpal stream */ Ok(()) }

    fn write(&mut self, packet: AudioPacket, _converter: &mut Converter) -> SinkResult<()> {
        if let AudioPacket::Samples(samples) = packet {
            // 1. Downcast f64 -> f32 and push copy to lock-free ring buffer (rtrb/ringbuf)
            //    for 60fps FFT spectrum & beat detection
            // 2. Push f32 samples to shared CPAL WASAPI audio output ring buffer
        }
        Ok(())
    }
}
```

Direct playback without Spotify Connect remote dependency uses `player.load(SpotifyUri::from_uri("spotify:track:...")?, true, 0)`.

---

### 2.2 Spotify Web API Changes & Lockdowns (Nov 2024 – Mar 2026)

Between late 2024 and early 2026, Spotify fundamentally locked down its public Web API to block data scraping and AI training:

| Milestone | Date | Verified Changes & Impact |
| :--- | :--- | :--- |
| **Core Endpoint Deprecations** | Nov 27, 2024 | Returned **`403 Forbidden`** for new/Dev-Mode apps on `GET /v1/audio-features`, `GET /v1/audio-analysis`, `GET /v1/recommendations`, `GET /v1/artists/{id}/related-artists`, featured/category/editorial playlists, and 30s `preview_url` on `SimpleTrack`. |
| **Extended Quota Freeze** | May 15, 2025 | Restricted Extended Quota Mode strictly to registered businesses with established commercial apps boasting **≥ 250,000 Monthly Active Users (MAU)**—effectively barring indie and open-source desktop players permanently. |
| **Dev Mode Lockdown** | Feb–Mar 2026 | 1. **Premium Required:** Developer app owner must maintain an active Spotify Premium subscription or the Client ID stops functioning.<br>2. **5-User Allowlist Cap:** Development Mode capped at **5 authorized test users** per Client ID (later permitting up to 25 Client IDs per dev, still unusable for a shared public app key).<br>3. **Search Capped at 10:** `GET /v1/search` maximum `limit` restricted to **10** in Dev Mode.<br>4. **Bulk & Browse Endpoints Removed:** Removed `GET /albums` (several albums), `GET /artists` (several artists), `GET /artists/{id}/top-tracks`, and `GET /browse/new-releases`. Single-entity `GET /albums/{id}` and `GET /artists/{id}` remain.<br>5. **Library Consolidation:** Legacy `PUT/DELETE /me/tracks`, `/me/albums`, `/me/shows` consolidated into unified URI-based `PUT/DELETE/GET /me/library`.<br>6. **Loopback Enforcement:** Strict `127.0.0.1` redirect URIs enforced (rejecting `localhost`). |

**Critical Consequence for SYNAPSE:**
* **Never ship a single hardcoded Spotify Web API Developer Client ID** expecting public users to browse/search Spotify—it will break after 5 users.
* Instead, use a **3-tier hybrid strategy**:
  1. **Playback & Core Track/Album Metadata:** `librespot-oauth` + `librespot-metadata` (`spclient`) + `librespot-playback` (zero Dev Mode 5-user cap).
  2. **Discovery, Album Discographies & High-Res Art:** Unauthenticated public APIs (Section 3.3: Deezer, MusicBrainz, Cover Art Archive, iTunes).
  3. **Optional User Playlists / Saved Library Sync:** Support **Bring-Your-Own Client ID** (guided 2-minute setup using `http://127.0.0.1:<port>/callback`, identical to `ncspot` and `spotify_player`) utilizing the new `/me/library` and single-resource endpoints, plus Spotify Connect handoff.

---

### 2.3 Playback Architecture Comparison: `librespot` vs. Web Playback SDK vs. Spotify Connect

#### WebView2 (Tauri) vs. Electron Widevine DRM Verification
* **Spotify Web Playback SDK** strictly requires **Encrypted Media Extensions (EME)** with **Google Widevine CDM**.
* **Tauri on Windows (WebView2):** WebView2 uses Microsoft Edge's Evergreen runtime. While PlayReady is natively supported, exposing Google Widevine CDM inside an embedded WebView2 host is unreliable and sensitive to OS/sandbox policies; worse, **Tauri on macOS (`WKWebView` = FairPlay only) and Linux (`WebKitGTK`) cannot load Widevine at all**, killing cross-platform portability.
* **Vanilla Electron:** Does **not** bundle Google's proprietary Widevine binaries. Developers must switch to the third-party **`castLabs/electron-releases`** fork, deal with Verified Media Path (VMP) signing requirements, and still encounter sporadic `500 Internal Server Error` failures on Spotify's `/widevine-license/v1/audio/license` endpoint.
* **Dealbreaker for Visualizers:** Because EME decrypts audio inside a protected CDM pipeline, browser `Web Audio API` (`MediaElementAudioSourceNode` / `AnalyserNode`) outputs **silence/zeroed data** for Widevine-encrypted streams—making real-time audio-reactive shaders impossible without brittle OS-level WASAPI loopback capture.

| Capability | Embedded `librespot` (Rust) | Spotify Web Playback SDK | Spotify Connect Remote Control |
| :--- | :--- | :--- | :--- |
| **Standalone (No Official App Needed)** | **Yes** | Yes | **No** (official app must run) |
| **Works in Tauri / WebView2** | **Yes (100% Native Rust)** | Fragile on Win; **Impossible** on macOS/Linux | Yes (HTTP only) |
| **Works in Vanilla Electron** | Only via native N-API addon | **No** (requires castLabs fork) | Yes |
| **Direct PCM Access for FFT Visualizer** | **Yes (`AudioPacket::Samples`)** | **No** (blocked by Widevine EME) | **No** |
| **Audio Quality** | Up to 320 kbps Ogg Vorbis | Up to 256 kbps AAC | Depends on target device |
| **Spotify Premium Required** | Yes | Yes | Yes |
| **Official Spotify ToS Risk** | Unofficial protocol (standard across `ncspot`, `spotify_player`, `spotifyd`, `Folia`) | Official SDK | Official Web API |

### 2.4 How Existing Standalone Clients Handle Spotify
* **`ncspot`** & **`spotify_player`** (Rust): Built directly on `librespot`, caching reusable credentials locally (`~/.config/...`), authenticating via `librespot-oauth` PKCE or Zeroconf, and allowing users to supply their own Client ID for Web API calls. Strictly require Spotify Premium.
* **`psst`** (Rust GUI): Implements native Rust audio decoding + Spotify binary session protocols directly to avoid Chromium/Electron bloat.
* **`Folia Major`** (Electron): Explicitly bypassed the Web Playback SDK in favor of a native `librespot_addon.node` binary for desktop Spotify playback.

**Verdict:** Embedding `librespot` (`v0.8.0+`) directly inside SYNAPSE's Rust backend (Tauri v2) is overwhelmingly superior to both the Web Playback SDK and Electron/castLabs.

---

## 3. NetEase Cloud Music, Local Library & Unauthenticated Discovery APIs

### 3.1 NetEase Cloud Music Integration
NetEase Cloud Music serves a dual role in SYNAPSE: (1) an optional full streaming provider (especially strong for CJK/ACG/Asian catalogs and Hi-Res audio for VIP users), and (2) a **best-in-class word-by-word lyrics source (`yrc` + `tlyric` + `romalrc`)** usable even when playing Spotify or local tracks.

* **Client Libraries (Native Rust vs. Node Sidecar):**
  * **Upstream Reference:** `Binaryify/NeteaseCloudMusicApi` is largely stagnant; **`NeteaseCloudMusicApiEnhanced`** (`api-enhanced`) is the actively maintained Node.js community fork tracking NetEase's `weapi`, `eapi`, `linuxapi`, `xeapi`, and `neapi` request encryption schemes.
  * **Recommended Native Rust Crate:** **`ncm-api-rs`** (`ncmapi`) — a pure-Rust port inspired by `NeteaseCloudMusicApiEnhanced` using `tokio` + `reqwest` + pure-Rust AES/RSA crypto for `weapi`, `eapi`, and `linuxapi`. Eliminates shipping a Node.js sidecar binary!
* **QR Code Authentication Flow (Recommended):** Avoids password risk-control blocks and captchas:
  1. `GET /login/qr/key` → obtain unique `unikey`.
  2. `GET /login/qr/create?key=<unikey>&qrimg=true` → render base64 QR code in UI.
  3. Poll `GET /login/qr/check?key=<unikey>`:
     * `800`: QR expired (regenerate)
     * `801`: Waiting for scan
     * `802`: Scanned, awaiting confirmation in mobile app
     * `803`: Authorized → extract and securely persist the **`MUSIC_U`** session cookie.
* **Streaming URLs & VIP vs. Non-VIP:**
  * Endpoint: `/song/url/v1?id=<song_id>&level=<level>` (`standard`, `higher`, `exhigh`, `lossless`, `hires`).
  * Attach the persisted `MUSIC_U` cookie. **VIP accounts** unlock full tracks and Lossless/Hi-Res streams; **free/unauthenticated accounts** are restricted to 30-second previews on VIP-gated tracks and 128 kbps on free tracks.
* **Advanced Lyrics (`/lyric/new?id=<song_id>`):**
  * `lrc`: Standard line-synced LRC.
  * **`yrc`**: Syllable/word-level millisecond timing format (`[lineStart,lineDuration](wordStart,wordDuration,0)word...`).
  * **`tlyric`**: Synchronized translations (typically Chinese; useful as secondary subtitle layer).
  * **`romalrc`**: Synchronized romanization (Romaji/Pinyin/Romanized Korean).

---

### 3.2 Local Audio Library (Day-One Zero-Login Playback)
Making local playback a first-class citizen ensures SYNAPSE launches with **zero logins required**, supports audiophile lossless formats, and demonstrates real-time shaders immediately.

| Crate | Verified Latest Version (Late 2026) | Role in SYNAPSE |
| :--- | :--- | :--- |
| **`symphonia`** | **`v0.6.1`** | Pure-Rust demuxer & decoder supporting FLAC, MP3, WAV, OGG/Vorbis, AAC/M4A, ALAC, AIFF, Opus/MKV. Zero external FFmpeg/C dependencies. |
| **`cpal`** | **`v0.18.2`** | Low-level cross-platform audio I/O (Windows WASAPI, macOS CoreAudio, Linux PipeWire/PulseAudio) with unified error API & hardware timestamps. |
| **`rodio`** | **`v0.23.0`** | High-level playback wrapper over `cpal` + `symphonia` (convenient for rapid prototyping; direct `symphonia` + `cpal` is preferred for SYNAPSE's unified PCM mixer/FFT tap). |
| **`lofty`** | **`v0.26.0`** | Fast tag parser/writer for ID3v1/v2, Vorbis Comments, MP4/iTunes atoms, APE, RIFF INFO; extracts `Album`, `AlbumArtist`, `DiscNumber`, `TrackNumber`, `Year`, `ISRC`, `LYRICS`/`USLT`, and embedded cover art (`Picture`). |

* **Folder Scanning Architecture:** Use `walkdir` + `notify` (filesystem watcher) + parallel `rayon` metadata extraction via `lofty` into a local **SQLite** database (`rusqlite` / `sqlx`), extracting embedded album art once into a content-hashed disk cache (`%LOCALAPPDATA%\SYNAPSE\cache\art\<sha256>.webp`).
* **Unified Audio Engine Benefit:** Because `symphonia` (local files + NetEase HTTP streams) and `librespot` (`AudioPacket::Samples`) both produce raw PCM samples in Rust, all sources feed into **one shared `cpal` WASAPI output + lock-free FFT ring buffer**. Gapless transitions, volume/EQ, and audio-reactive visuals work identically across every provider.

---

### 3.3 Unauthenticated Album-First Discovery & Metadata APIs (Zero API Keys in 2026)

To deliver a fast, rich album-first browsing experience **before any login** (and to replace deprecated Spotify Web API endpoints), combine these four verified zero-key APIs behind a local SQLite cache:

| Provider | API Key Needed? | Verified Rate Limit / Rules | Primary Strength in SYNAPSE |
| :--- | :--- | :--- | :--- |
| **MusicBrainz API** (`musicbrainz.org/ws/2`) | **No** (read-only) | **1 req/sec per IP**; mandatory descriptive `User-Agent` (`SYNAPSE/0.1 (contact)`). Exceeding → `503`. | Canonical **Release Groups** (cleanly separates Studio Albums vs. EPs vs. Singles vs. Live), multi-disc tracklists, ISRCs, artist bios/links, release dates. |
| **Cover Art Archive** (`coverartarchive.org`) | **No** | Polite pacing (~1 req/sec); keyed by MusicBrainz MBID. Exceeding → `503`/`404`. | Uncropped archival-quality front/back/booklet cover art (`500px`, `1200px`, original resolution). |
| **Deezer Public API** (`api.deezer.com`) | **No** (public catalog) | Dynamic; community safe ceiling **~50 req / 5 sec** (`403`/`429` if abused). | Fast search (`/search/album`, `/search/artist`), clean artist discographies (`/artist/{id}/albums`), album tracklists (`/album/{id}`), charts (`/chart`), 1000×1000 `cover_xl`, **and 30-second MP3 preview URLs**! |
| **iTunes Search API** (`itunes.apple.com`) | **No** | **~20 calls/min per IP** (`429 Too Many Requests` if exceeded). | Ultra-reliable fuzzy search & lookup fallback; rewrite `100x100bb.jpg` artwork URLs to `1000x1000bb.jpg` / `3000x3000bb.jpg` for crisp fullscreen backgrounds. |

**Recommended Discovery Strategy:**
1. **Interactive Search / Explore / Charts / Instant Album Grids:** Query **Deezer Public API** first (fast, generous 50 req/5s burst, gives instant 1000px art + 30s previews).
2. **Deep Album Metadata / Clean Discography Grouping / ISRC Matching:** Enrich lazily in the background via **MusicBrainz** (throttled strictly to 1 req/sec via a token-bucket queue) + **Cover Art Archive**.
3. **High-Res Artwork Fallback & Secondary Lookup:** Use **iTunes Search API** strictly as a cached fallback (respecting its 20 req/min cap).
4. **Cross-Provider Track Resolution:** Resolve discovered albums/tracks to playable URIs via **ISRC** (exact match) or normalized `(Artist, Album, Track, Duration ±3s)` matching against the user's Local Library → Spotify (`librespot`) → NetEase Cloud Music.

---

## 4. Lyrics, Discord Rich Presence, Last.fm & Windows SMTC

### 4.1 Lyrics Waterfall, Parsing & Offline CJK Romanization

#### A. Multi-Source Lyrics Waterfall
Query in priority order and cache parsed results in local SQLite keyed by `(artist, title, album, duration)`:
1. **Local Embedded / Sidecar Files:** Embedded `SYLT`/`USLT`/`LYRICS` tags via `lofty`, plus adjacent `.ttml`, `.lrc` (including Enhanced LRC `<mm:ss.xx>word`), and `.txt` files.
2. **NetEase `/lyric/new`:** Best free source for **word-by-word (`yrc`)** syllable timings, synced translations (`tlyric`), and romanization (`romalrc`).
3. **LRCLIB (`https://lrclib.net`):** Free, open-source (built in Rust/Axum/SQLite), **no API key**, `Access-Control-Allow-Origin: *`, requires custom `User-Agent` header (`SYNAPSE v0.1.0 (https://...)`).
   * **Exact Match:** `GET /api/get?artist_name=...&track_name=...&album_name=...&duration=<sec>` (matches within ±2s duration window).
   * **Fuzzy Fallback:** `GET /api/search?q=...` (or explicit `track_name`, `artist_name`, `album_name`).
   * **Record Lookup:** `GET /api/get/{id}`.
   * **Publishing (optional):** `POST /api/request-challenge` (Proof-of-Work) → `POST /api/publish`.
   * **Response Fields:** `id`, `trackName`, `artistName`, `albumName`, `duration`, `instrumental` (bool), `plainLyrics`, `syncedLyrics` (standard `[mm:ss.xx]` LRC), and `hasWordSync` (backed by LRCLIB's internal YAML `lyricsfile` schema storing `lines[].words`).

#### B. Unified Lyric AST (Supporting YRC, TTML, Enhanced LRC & LRC)
Parse all upstream formats into a single canonical Rust struct serialized to the frontend:
* **Line-level:** `start_ms`, `end_ms`, `text`, optional `translation`, optional `romanization`, optional `agent/voice` (for TTML duets/background vocals).
* **Word/Syllable-level (optional `Vec<LyricSyllable>`):** `start_ms`, `end_ms`, `text` — populated from NetEase `yrc`, TTML `<span begin="..." end="...">`, Enhanced LRC `<mm:ss.xx>`, or LRCLIB YAML word-sync. When absent, the fullscreen stage gracefully falls back to smooth line-level spring physics.

#### C. Offline CJK Romanization in Rust
When upstream `romalrc` is unavailable, generate romanization completely offline in Rust (zero API keys, zero network latency):
* **Japanese (Kanji + Kana → Rōmaji):**
  * High accuracy: **`lindera`** (morphological tokenizer with IPADIC/UniDic) or **`vibrato`** to extract kana readings, piped into **`wana_kana`** (`.to_romaji()`).
  * Lightweight alternative: **`kakasi`** (pure-Rust port of `pykakasi`/`KAKASI` supporting Kanji/Hiragana/Katakana → Rōmaji directly).
* **Chinese (Hanzi → Hanyu Pinyin):** **`pinyin`** (`mozillazg`) — supports tone marks, numbered tones, and polyphone (`多音字`) handling.
* **Korean (Hangul → Revised Romanization):** **`korean_romanize`** (direct Hangul → Latin romanization) and **`rustkorean`** (Jamo decomposition utilities).
* *Language detection:* Detect script composition per line (Hiragana/Katakana presence → Japanese; Hangul range `U+AC00..U+D7AF` → Korean; pure CJK Unified Ideographs → Chinese) before dispatching to the matching romanizer.

---

### 4.2 Discord Rich Presence in Rust (`Listening` Activity Type 2)

* **Crate Tradeoffs:**
  * **`discord-rich-presence` (`v1.0` / `v1.1`):** Minimal, battle-tested local IPC named-pipe (`\\.\pipe\discord-ipc-{0..9}`) client requiring **zero OAuth**. However, its high-level typed builder in v1.0/1.1 **does not natively expose `ActivityType` or `status_display_type`** without sending custom JSON payloads.
  * **`discord-presence`** (`jewlexx`) & **`rust-discord-activity`:** Local IPC crates that expose `ActivityType::Listening` (type `2`) and external URL assets/buttons natively.
  * **`discord_social_rpc`:** Full builder for `ActivityType::Listening` and `Assets`, but uses OAuth2/user access tokens—unnecessary friction for a local music player.
* **Recommended Approach for SYNAPSE:** Use **`discord-presence`** / **`rust-discord-activity`**, or implement a lean ~150-line native Windows named-pipe (`\\.\pipe\discord-ipc-0`) IPC client in Rust using `serde_json` so SYNAPSE has direct, zero-lag control over Discord's latest RPC fields:
  * `"type": 2` (**`Listening`** — displays *"Listening to SYNAPSE"* or track/artist depending on `status_display_type`).
  * `"status_display_type"`: Controls whether Discord's status subtitle shows the app name, artist (`state`), or track (`details`).
  * `"details"`: Track title; `"state"`: Artist name.
  * `"timestamps"`: `{ "start": <epoch_ms>, "end": <epoch_ms> }` — renders Discord's live playback progress bar! Clear/omit `timestamps` when paused so the bar freezes/hides accurately.
  * `"assets"`: `{ "large_image": "<public_https_cover_url>", "large_text": "<album_name>", "small_image": "<provider_icon_key>", "small_text": "SYNAPSE" }`.
  * *Local File Artwork Tip:* Discord IPC requires a publicly reachable `https://` URL for dynamic cover art (local `file://` paths are rejected). For local tracks, resolve a public artwork URL via the cached Cover Art Archive / Deezer / iTunes lookup and pass that URL to `large_image`, falling back to an uploaded Discord Developer Portal app asset key.

---

### 4.3 Last.fm Scrobbling API

* **Desktop Authentication Flow:**
  1. Call `auth.getToken` (`api_key`, `api_sig`) → receive temporary `token` (valid 60 minutes).
  2. Open default browser to `https://www.last.fm/api/auth/?api_key=<KEY>&token=<TOKEN>`.
  3. After user approves, call `auth.getSession` (`api_key`, `token`, `api_sig`) → receive permanent Session Key (`sk`).
  4. Store `sk` securely in Windows Credential Manager (via the Rust `keyring` crate).
  * *Signing (`api_sig`):* Sort all request parameters alphabetically (excluding `format` and `callback`), concatenate `<key><value>`, append the app's `shared_secret`, and compute UTF-8 MD5 hex digest.
* **Core Write Endpoints:** HTTP `POST` (`application/x-www-form-urlencoded`, UTF-8) to `https://ws.audioscrobbler.com/2.0/`:
  * `track.updateNowPlaying`: Fire on track start/resume (`artist`, `track`, optional `album`, `duration`, `sk`, `api_key`, `api_sig`).
  * `track.scrobble`: Submit completed listens—supports **batching up to 50 scrobbles** per request (`artist[0..49]`, `track[0..49]`, `timestamp[0..49]` in UTC Unix seconds of track start).
* **Official Scrobble Eligibility Rules & Edge Cases:**
  * Track duration MUST be **> 30 seconds**.
  * Track MUST be played for **≥ 50% of its duration OR ≥ 4 minutes (240 seconds)**, whichever comes first.
  * **Implementation Hygiene:**
    * Measure **actual accumulated playing time** via a monotonic clock (do not count paused time or scrubbed-over jumps).
    * **Repeats:** When a track loops (`Repeat One`), reset the start timestamp and accumulated playback counter so each full repeat legitimately scrobbles.
    * **Skips:** Skipping before threshold discards the candidate cleanly.
    * **Offline Outbox Queue:** Persist every eligible scrobble to a local SQLite `scrobble_queue` table immediately upon hitting the threshold; a background worker drains the queue in batches of up to 50 with exponential backoff when offline or when Last.fm returns transient `5xx`/error `11`/`16` responses.

---

### 4.4 Windows SMTC (System Media Transport Controls)

| Approach | Version | Pros | Cons |
| :--- | :--- | :--- | :--- |
| **`souvlaki`** | `v0.9.x` | Cross-platform (Windows SMTC, macOS MPRIS/NowPlaying, Linux MPRIS); easy `MediaMetadata` (`title`, `artist`, `album`, `duration`, `cover_url`). | Windows `cover_url` requires `file:///` or `http(s)://` URI (awkward for in-memory embedded FLAC art); limited control over Windows 11 timeline scrubbing & `PlaybackPositionChangeRequested`. |
| **Direct `windows` crate (WinRT)** (or `smtc-suite` / `smtc-tokio`) | `windows` `v0.61+` | Full native Windows 10/11 SMTC via `ISystemMediaTransportControlsInterop::GetForWindow(hwnd)`: in-memory `RandomAccessStreamReference::CreateFromStream` for album art (zero temp files!), full `SystemMediaTransportControlsTimelineProperties` scrubber sync (100ns `TimeSpan` ticks), and bidirectional `PlaybackPositionChangeRequested` + `ButtonPressed` handlers. | Windows-only implementation (easily gated behind `#[cfg(target_os = "windows")]` trait). |

**Recommendation:** Since SYNAPSE is a Windows-first desktop player, implement a clean `MediaControlsBackend` trait with a **direct `windows` crate (`v0.61+`) WinRT SMTC backend** (features: `Media`, `Media_Playback`, `Storage_Streams`, `Foundation`, `Win32_Foundation`, `Win32_System_WinRT`). Attach it to Tauri's main window `HWND` via `ISystemMediaTransportControlsInterop::GetForWindow`, feed embedded or cached cover art directly through `RandomAccessStreamReference`, update `TimelineProperties` on play/pause/seek/track-change (not every millisecond—Windows interpolates smoothly when status is `Playing`), and wire `PlaybackPositionChangeRequested` directly into SYNAPSE's audio engine seek channel.

---

## 5. Recommended SYNAPSE Provider & Audio Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                     Tauri v2 WebView2 Frontend (UI)                     │
│  Album-First Discovery • Fullscreen Lyrics Stage • 60 FPS WebGL Shaders │
└───────────────────▲──────────────────────────────▲──────────────────────┘
                    │ Tauri IPC / Events           │ Binary FFT / Peaks
┌───────────────────┴──────────────────────────────┴──────────────────────┐
│                        SYNAPSE Rust Core Backend                        │
│                                                                         │
│  ┌──────────────────────┐  ┌──────────────────────────────────────────┐ │
│  │  Discovery & Cache   │  │           Playback Providers             │ │
│  │ • Deezer Public API  │  │ • Local Files (symphonia 0.6 + lofty 0.26)│ │
│  │ • MusicBrainz (1/s)  │  │ • Spotify Premium (librespot 0.8 + PKCE) │ │
│  │ • Cover Art Archive  │  │ • NetEase Cloud Music (ncm-api-rs / QR)  │ │
│  │ • iTunes (fallback)  │  └────────────────────┬─────────────────────┘ │
│  │ • SQLite Local Cache │                       │ Unified f32/f64 PCM   │
│  └──────────────────────┘                       ▼                       │
│  ┌──────────────────────┐  ┌──────────────────────────────────────────┐ │
│  │  Lyrics & Language   │  │     Unified Audio Engine (cpal 0.18)     │ │
│  │ • Local/Sidecar LRC  │  │  [Decoder/Sink] ──► Lock-free RingBuf    │ │
│  │ • NetEase YRC/tlyric │  │        ├──► WASAPI Hardware Output       │ │
│  │ • LRCLIB API         │  │        └──► Real-Time FFT & Beat Engine  │ │
│  │ • Offline CJK Romaji │  └──────────────────────────────────────────┘ │
│  └──────────────────────┘  ┌──────────────────────────────────────────┐ │
│                            │           OS & Social Bridges            │ │
│                            │ • Windows SMTC (windows 0.61 WinRT)      │ │
│                            │ • Discord IPC (Type 2 Listening + URLs)  │ │
│                            │ • Last.fm (SQLite Outbox, 50% / 4m rule) │ │
│                            └──────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────────┘
```

### Summary of Recommended Crate Stack (Verified Late-2026 Versions)
* **Spotify Playback:** `librespot-core`, `librespot-playback`, `librespot-oauth`, `librespot-metadata`, `librespot-connect` (`v0.8.0+`)
* **Local Decoding & Output:** `symphonia` (`v0.6.1`), `cpal` (`v0.18.2`), `lofty` (`v0.26.0`)
* **NetEase Client:** `ncm-api-rs` (pure Rust `weapi`/`eapi`/`linuxapi`)
* **Offline CJK Romanization:** `lindera` + `wana_kana` (or `kakasi`), `pinyin`, `korean_romanize`
* **Windows SMTC:** `windows` (`v0.61+` WinRT `SystemMediaTransportControls`)
* **Discord RPC:** Custom Windows named-pipe IPC framer (or `discord-presence` / `rust-discord-activity`) supporting `ActivityType::Listening` (type 2), `status_display_type`, timestamps, and public HTTPS cover art URLs
* **Secret Storage & Cache:** `keyring` (Windows Credential Manager for Last.fm `sk`, NetEase `MUSIC_U`, Spotify OAuth tokens) + `rusqlite` (local metadata, lyrics, artwork index, and offline Last.fm scrobble outbox)

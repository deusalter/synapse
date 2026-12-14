# SYNAPSE — System Architecture

> **SYNAPSE** is a Windows desktop music player uniting **album-first music discovery**, **standalone multi-provider playback**, **Cognitive Maximalism** (Nous Research / Designers Republic / Risograph graphic design), and a **real-time GPU-accelerated audio-reactive generative art engine**.

---

## 1. Core Architectural Decisions

1. **Platform: Tauri v2 (`2.13.0`) + Rust Backend + React 19 / TypeScript / WebGL2 Frontend**
   - Native Rust backend embeds all audio decoding, Spotify (`librespot`), NetEase (`weapi`/`eapi`), real-time FFT DSP, Windows WASAPI loopback, Windows WinRT SMTC, Discord named-pipe IPC, Last.fm scrobbling, and SQLite (`rusqlite` bundled) inside a single compiled binary (~12–25 MB, ~50–90 MB RAM).
   - Frontend executes in Edge WebView2 (`Chromium 158`, ANGLE D3D11 hardware WebGL2) with exact browser parity against locally installed Microsoft Edge for sub-second automated Playwright visual testing.
   - Clean-room implementation (not a fork of AGPL-3.0 Folia Major).

2. **Unified Audio & Real-Time Visualization Pipeline**
   - All native playback sources (**Local FLAC/MP3/WAV/OGG/M4A/Opus via `symphonia`**, **HTTP Streams for NetEase & Deezer previews**, and **Spotify Premium via `librespot`**) feed a single **CPAL WASAPI** output sink AND simultaneously tap raw pre-volume stereo `f32` PCM samples into a lock-free SPSC ring buffer (`rtrb`).
   - **Windows WASAPI Loopback** (`wasapi` process loopback for Win10 20348+/Win11 + default render endpoint loopback fallback) provides real-time audio reactivity even for external/system audio or Spotify Connect playback.
   - A dedicated 60Hz Rust DSP thread (`realfft`) extracts dual-resolution STFT features (4096-pt Blackman-Harris + 1024-pt Hann), 6 perceptual Bark bands, 32-band harmonic profile, SuperFlux percussive onsets (kick/snare/hat), causal Streaming HPSS (harmonic sustain vs percussive energy), timbral descriptors, multi-timescale loudness envelopes (`section_energy` over 4–10s for quiet-vs-climax dynamics), comb-filter BPM/PLL beat phase, and a track-seeded Macro Evolution Clock.
   - Emitted as a **256-byte (`64 × f32`) `AudioAnalysisFrame`** over a binary Tauri v2 `Channel<tauri::ipc::Response>` (`InvokeResponseBody::Raw`), uploaded directly to a WebGL2 `std140` Uniform Buffer Object with zero React re-renders and zero GC pressure.

3. **Zero-Login Day-One Album-First Discovery + Multi-Provider Playback**
   - **Zero-Key Discovery Layer (SQLite-cached):**
     - **Deezer Public API**: Instant album/artist/track/playlist search (including multilingual queries), artist discographies, album tracklists, charts, 1000px artwork, and playable 30-second MP3 previews out of the box.
     - **MusicBrainz API** (strict 1 req/s token bucket) + **Cover Art Archive**: Canonical Release Groups (Studio Albums / EPs / Singles / Live / Compilations), ISRCs, and archival artwork.
     - **iTunes Search API** (rate-limited fallback): High-resolution (`1000px+`) artwork & secondary lookup.
   - **Local Audio Library (`symphonia` + `lofty` + `walkdir`):** Instant folder scanning, embedded art caching, multi-disc album grouping, ID3/Vorbis/MP4 metadata, gapless/lossless playback.
   - **Standalone Spotify Premium (`librespot`):** Native OAuth 2.0 PKCE (`127.0.0.1:8898`) + Zeroconf Spotify Connect receiver + direct `SpotifyUri` streaming (up to 320 kbps) with custom PCM tap sink, plus optional Bring-Your-Own Spotify Client ID for user playlist/library sync under 2026 Spotify Dev Mode rules.
   - **NetEase Cloud Music:** Pure-Rust encrypted API client (`weapi`/`eapi`), QR Code login (`MUSIC_U` persisted in Windows Credential Manager), track search/streaming, and word-by-word `yrc` + `tlyric` + `romalrc` lyrics.

4. **Lyrics, Social & Windows OS Integrations**
   - **Lyrics Waterfall:** Local embedded/sidecar (`.lrc` / `.ttml`) → NetEase `/lyric/new` (`yrc` syllable-synced + `tlyric` translation + `romalrc` romanization) → **LRCLIB** (`lrclib.net/api/get` & `/api/search`) → offline script-aware CJK romanization fallback (Japanese Kana/Kanji, Chinese Pinyin, Korean Hangul).
   - **Discord Rich Presence:** Native Windows named-pipe IPC (`\\.\pipe\discord-ipc-{0..9}`) with `ActivityType::Listening` (`type: 2`), live start/end progress timestamps, album tooltip, and public HTTPS cover art URLs.
   - **Last.fm Scrobbling:** Desktop OAuth token flow, `keyring` credential storage, `track.updateNowPlaying`, and SQLite-backed offline outbox (`track.scrobble`, batched up to 50) strictly enforcing `duration > 30s` and `active_play_time >= min(50%, 240s)` across repeats, skips, pauses, and offline sessions.
   - **Windows SMTC:** Direct WinRT (`windows` crate `0.62`) `ISystemMediaTransportControlsInterop::GetForWindow(hwnd)` with in-memory artwork stream, Windows 11 timeline scrubber sync, and bidirectional play/pause/next/prev/seek handlers.

5. **Cognitive Maximalism Visual Identity & 5-Family WebGL2 Generative Engine**
   - **Unified Design Language:** Synthesizes **Nous Research** cyber-classical obsidian/parchment print artifacts, **The Designers Republic** weaponized modular Swiss grids & barcode catalog stamps, and **Risograph / Acid Graphics** spot-ink overprinting & halftone dithering.
   - **3 Switchable Pressing Themes:** `NOUS CODEX` (Obsidian Moss + Parchment + Cobalt/Ochre/Acid), `RISO PRESS` (Uncoated Rag Paper + Soy Black + Fluorescent Pink/Blue/Sunflower), `HYPER-GRID` (Void Carbon + Signal Bone + Acid Lime/Hazard Vermilion/Cyan).
   - **3-Tier Sensory Dial:** `HYPERFOCUS` / `STANDARD` / `OVERDRIVE`.
   - **4 Artwork Render Modes:** `RAW` / `BAYER` / `XEROX` (Atkinson 1-bit) / `RISO-2P` (OKLab 2-drum spot-ink halftone).
   - **5 Fullscreen WebGL2 Generative Art Families:**
     1. `synaptic_fluid` — Synaptic Fluid / Ink Bleed (Navier-Stokes + Chromatic Plate Split)
     2. `event_horizon` — Event Horizon (Schwarzschild geodesic integration, Bark spectrum as the accretion disk, beat shock ring, polar jets)
     3. `pulsar_ridge` — Pulsar Ridge (64×128 spectrum history ping-pong, front-to-back hidden-line ridge walk)
     4. `gate_run` — Gate Run (analytic corridor of twisting gates, camera locked to one gate per beat)
     5. `cover_relief` — Cover Relief (the album cover engraved as scanlines, lifted row by row by the spectrum)
   - All 5 families route through a shared **Nous Optical Print Stage** post-processing pass (coarse pixelation `1x–6x`, transient chromatic displacement, `8×8` Bayer & `64×64` blue-noise dithering, OKLab 5-stop quantization from album cover or 6 curated palettes, xerographic grain, scanlines, and Bayer dither-dissolve family crossfades).

---

## 2. High-Level Data & Control Flow

```text
[React/WebGL2 UI] ──(Tauri invoke)──► [commands/mod.rs]
       ▲                                      │
       │ (Events: playback/queue/lyrics)      ├──► [audio/mod.rs] ──► CPAL WASAPI Out
       │ (Channel: 256B AudioAnalysisFrame)   │         │ (rtrb PCM tap / WASAPI loopback)
       └──────────────────────────────────────┤         ▼
                                              │    [audio/dsp.rs (60Hz realfft)]
                                              ├──► [providers/{local,discovery,spotify,netease}]
                                              ├──► [integrations/{lyrics,discord_rpc,lastfm,smtc}]
                                              └──► [db.rs (SQLite WAL)]
```

## 3. Artwork Custom Protocol (`synapse://art/<key>`)

To eliminate WebGL2 CORS canvas tainting and support offline embedded FLAC/MP3 covers seamlessly, the Rust backend registers `synapse://` via `tauri::Builder::register_uri_scheme_protocol`:
- `synapse://art/local/<hash>` serves extracted local cover art from `%LOCALAPPDATA%/SYNAPSE/art-cache/`.
- `synapse://art/proxy?url=<encoded>` fetches remote HTTPS album art, caches it to disk, and returns it with `Access-Control-Allow-Origin: *` and `Cache-Control: public, max-age=31536000`.
- When running the frontend standalone in Vite (for rapid Playwright UI tests), `resolveArtUrl()` gracefully falls back to the direct HTTPS URL or procedural SVG placeholder.

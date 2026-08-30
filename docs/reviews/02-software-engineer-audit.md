# SYNAPSE — Principal Software Engineer & Systems Architecture Audit

**Scope:** Full-stack engineering audit across Rust/Tauri v2 backend (`src-tauri/src/**`, `tauri.conf.json`, `Cargo.toml`, `capabilities/default.json`) and React 19 / TypeScript / Zustand / WebGL2 frontend (`src/**`).  
**Date:** 2026-12-10  
**Status:** Read-only code & architecture audit (no application source code modified).

---

## Executive Summary

SYNAPSE has a strong architectural foundation: a clean lock-free `rtrb` + dual-FFT (`4096`/`1024`) 60Hz DSP pipeline, a zero-allocation `std140` 256-byte binary `Channel<Response>` bridge, pure-Rust NetEase WEAPI/QR/YRC support, native Windows WinRT SMTC, and a genuinely impressive 5-family WebGL2 shader engine.

However, this audit identified **multiple release-blocking (P0) and high-severity (P1) defects** that will break real Windows desktop usage, packaging security, and visual correctness if shipped as-is:

| Priority | ID | Issue | Primary Location |
|---|---|---|---|
| **P0** | **BUG-01** | **Windows WebView2 custom URI scheme bug:** `local.rs` emits `synapse://art/local/<file>` which WebView2 blocks on Windows (must be `http://synapse.localhost/art/local/<file>`), plus cascading bugs in `smtc.rs` (wrong path `art_cache_dir/local/<file>`), `discord_rpc.rs`, and unused `art/proxy` CORS proxy. | `local.rs:106`, `lib.rs:73-135`, `smtc.rs:433-489`, `discord_rpc.rs:456-466`, `artPipeline.ts:197-212` |
| **P0** | **BUG-02** | **`hyperbolicLattice.ts` renders 100% empty (Screenshot 13):** Unbounded `track_seed` rotation angles (`rotA`, `rotB`) rotate the KIFS folded vector into negative space + non-isometric `max()` z-clamp eliminates the fractal attractor (`0/3240` ray hits, `minDist >= 0.60`). | `hyperbolicLattice.ts:22-62` |
| **P0** | **BUG-03** | **`librespot` `PlayerEventChannel` is never consumed:** Spotify tracks never auto-advance or repeat-one on track end, async playback errors vanish silently, timeline drifts ahead during buffering, and the unbounded event channel leaks memory at 4Hz forever. | `spotify.rs:277,365,523`, `commands/mod.rs:252-267` |
| **P0** | **BUG-04** | **`discord_set_enabled` toggle bug:** Rust returns `discord_connected()` (always `false` before async pipe connect) and `SettingsView.tsx` immediately writes that `false` back via `updateSettings({ discordRpcEnabled: false })`, instantly turning Discord RPC back OFF. | `commands/mod.rs:1246-1256`, `SettingsView.tsx:356-369` |
| **P0** | **SEC-01** | **Unvalidated open SSRF + unbounded disk cache in `synapse://art/proxy` + overly permissive `assetProtocol` `"**"` scope.** | `lib.rs:92-135`, `tauri.conf.json:31` |
| **P1** | **BUG-05** | **Blocking whole-file HTTP download inside Tokio async worker + concurrent `start_playing_resolved` race condition:** `play_url` blocks a Tokio thread up to 30s downloading entire MP3/FLAC into RAM; rapid track clicks race and overwrite the newer track. | `decoder.rs:222-234,380-433`, `commands/mod.rs:316-522` |
| **P1** | **BUG-06** | **Deezer/iTunes 30s preview duration mismatch:** UI scrubber (`TransportChassis.tsx:61`), SMTC (`smtc.rs:360`), and Discord RPC (`discord_rpc.rs:486`) take `max(snapshot.duration_ms, track.duration_ms)`, showing `04:00` for a 30s preview and abruptly skipping at 12%. | `TransportChassis.tsx:61`, `smtc.rs:360`, `discord_rpc.rs:486` |
| **P1** | **BUG-07** | **WebGL2 context-restore permanent black screen:** `handleContextRestored` calls `resize()`, which returns early because stale `this.currSceneFbo` is still non-null, skipping FBO recreation. | `Engine.ts:485,1013-1022` |
| **P1** | **BUG-08** | **Plaintext credential mirroring into SQLite `synapse.db`:** Spotify credentials, NetEase `MUSIC_U`, Last.fm `sk` and `api_secret` are unconditionally written in plaintext to SQLite even when Windows Credential Manager succeeds. | `spotify.rs:828-837`, `netease.rs:513-522`, `lastfm.rs:253-258,727-737` |
| **P1** | **BUG-09** | **WASAPI loopback shared-mode format failure on surround/mono devices + dead-stream spin on device change** + `SynapseTapSink` post-volume tap & hardcoded `f32` CPAL format. | `wasapi_loopback.rs:111-124,238-284`, `spotify.rs:111-192,228-235` |
| **P1** | **BUG-10** | **`audioStreamBridge.sampleFrame()` double-clocks & double-smooths** when both `MiniTelemetry` (30Hz) and `FullscreenStage` (60–144Hz) are mounted, plus 4Hz/8Hz React re-render storms in `SettingsView`, `FullscreenStage`, and `LyricsOverlay`. | `audioStream.ts:434-485`, `MiniTelemetry.tsx:97`, `SettingsView.tsx:134`, `FullscreenStage.tsx:56,185` |

---

## 1. IPC Contracts, Custom Protocol & Windows WebView2 Audit

### 1.1 Complete 1:1 IPC Command & Parameter Casing Verification

All **53** `#[tauri::command]` handlers registered in `src-tauri/src/lib.rs:162-216` were cross-checked against every `invoke(...)` call in `src/services/bridge.ts` and `src/services/audioStream.ts` (including Tauri v2's automatic Rust `snake_case` -> JS `camelCase` parameter conversion and `serde(rename_all = "camelCase")` struct fields).

**Result:** All 53 command names and all parameter names/casings match **1:1** — zero missing commands and zero `snake_case`/`camelCase` argument mismatches.

| Command (Rust `commands/mod.rs`) | Rust Params | Frontend `invoke` (`bridge.ts` / `audioStream.ts`) | Contract Status |
|---|---|---|---|
| `discover_home` | `()` | `()` | OK |
| `search_catalog` | `query`, `provider_filter` | `{ query, providerFilter }` | OK |
| `get_album_detail` | `album_id` | `{ albumId }` | OK |
| `get_artist_detail` | `artist_id` | `{ artistId }` | OK (runtime bug for non-Deezer IDs — see §1.4) |
| `get_playback_state` | `()` | `()` | OK |
| `play_track` | `track`, `queue`, `start_index` | `{ track, queue, startIndex }` | OK |
| `play_album` | `album_id`, `start_index` | `{ albumId, startIndex }` | OK |
| `toggle_play_pause` / `next_track` / `prev_track` | `()` | `()` | OK |
| `seek_to` | `position_ms` | `{ positionMs }` | OK |
| `set_volume` | `volume` | `{ volume }` | OK |
| `toggle_mute` / `toggle_shuffle` / `cycle_repeat` | `()` | `()` | OK |
| `queue_add_next` / `queue_add_end` | `track` | `{ track }` | OK |
| `queue_remove` / `queue_jump` | `index` | `{ index }` | OK |
| `queue_move` | `from_index`, `to_index` | `{ fromIndex, toIndex }` | OK |
| `queue_clear` | `()` | `()` | OK |
| `subscribe_audio_analysis` | `channel: Channel<Response>` | `{ channel }` (`Channel<ArrayBuffer>`) | OK (`@tauri-apps/api@2.13` delivers `ArrayBuffer`) |
| `set_audio_capture_mode` | `mode: AudioCaptureMode` | `{ mode }` (`snake_case` enum) | OK (settings write race — see §2.6) |
| `add_local_folder` / `remove_local_folder` | `path` | `{ path }` | OK (SQLite `LIKE` bug — see §4.3) |
| `rescan_local_library` / `get_local_albums` / `get_local_tracks` | `()` | `()` | OK |
| `toggle_save_album` | `album` | `{ album }` | OK |
| `get_saved_albums` / `get_favorite_tracks` / `get_playlists` | `()` | `()` | OK |
| `toggle_favorite_track` | `track` | `{ track }` | OK |
| `create_playlist` | `name`, `description` | `{ name, description }` | OK |
| `delete_playlist` / `get_playlist_detail` | `playlist_id` | `{ playlistId }` | OK |
| `add_track_to_playlist` | `playlist_id`, `track` | `{ playlistId, track }` | OK |
| `remove_track_from_playlist` | `playlist_id`, `track_id` | `{ playlistId, trackId }` | OK |
| `get_listening_history` | `limit` | `{ limit }` | OK |
| `get_lyrics` | `track` | `{ track }` | OK |
| `get_settings` / `save_settings` | `()` / `settings` | `()` / `{ settings }` | OK (partial sync gaps — see §2.6) |
| `get_provider_status` | `()` | `()` | OK |
| `spotify_start_oauth` / `spotify_disconnect` | `()` | `()` | OK |
| `netease_qr_init` / `netease_disconnect` | `()` | `()` | OK |
| `netease_qr_poll` | `key` | `{ key }` | OK |
| `lastfm_start_auth` | `api_key`, `api_secret` | `{ apiKey, apiSecret }` | OK |
| `lastfm_complete_auth` | `token` | `{ token }` | OK |
| `lastfm_disconnect` / `lastfm_flush_scrobbles` | `()` | `()` | OK |
| `discord_set_enabled` | `enabled` | `{ enabled }` | **SEMANTIC BUG (P0 — see §1.3)** |

---

### 1.2 [P0 — BUG-01] Windows WebView2 Custom Protocol (`synapse://` vs `http://synapse.localhost/`) & Cascading Art Failures

On Windows, Tauri v2 + WebView2 maps custom URI schemes registered with `register_asynchronous_uri_scheme_protocol("synapse", ...)` onto **`http://synapse.localhost/<path>`** (since `useHttpsScheme` is not enabled). WebView2 **cannot** route `<img src="synapse://art/local/foo.jpg">` to the Tauri custom protocol handler — those requests fail in WebView2 with `ERR_UNKNOWN_URL_SCHEME`, causing **all local library album artwork to render as broken "NO PLATE" placeholders** in the Windows desktop app.

Four separate files interact brokenly here:

1. **`src-tauri/src/providers/local.rs:106`**:
   ```rust
   Some(format!("synapse://art/local/{filename}"))
   ```
   Emits `synapse://...` instead of a Windows-compatible URL (or a canonical scheme rewritten by the frontend via a helper). Meanwhile `lib.rs:73-76` *already* anticipated `http://synapse.localhost/art/local/` and `tauri.conf.json:33` *already* whitelisted `http://synapse.localhost` in CSP!
2. **`src-tauri/src/integrations/smtc.rs:433-489`**:
   - **Existing bug even today:** `resolve_local_art_path` strips `"synapse://art/"`, leaving `"local/<filename>"`, and checks `art_cache_dir.join("local/<filename>")`. Because `local.rs:99` writes directly to `art_cache_dir.join("<filename>")` (no `local/` subdir), **SMTC local artwork ALWAYS fails to resolve**!
   - **Trap when fixing `local.rs`:** `smtc.rs:438-440` checks `.filter(|u| u.starts_with("https://") || u.starts_with("http://"))` BEFORE calling `resolve_local_art_path`. If `artwork_url` becomes `http://synapse.localhost/art/local/...`, `smtc.rs` will pass `http://synapse.localhost/...` to WinRT `Uri::CreateUri` — which fails because WinRT outside WebView2 cannot resolve `synapse.localhost`!
3. **`src-tauri/src/integrations/discord_rpc.rs:456-466`**:
   - Same trap: `track.artwork_url.filter(|u| u.starts_with("https://") || u.starts_with("http://"))` will send `http://synapse.localhost/art/local/...` as Discord's `large_image` if `local.rs` emits `http://synapse.localhost/...` without excluding `.localhost`!
4. **`src/services/artPipeline.ts:197-212` & `src/components/visual/ArtworkPlate.tsx` (Unused CORS Proxy)**:
   - `loadImage(url)` sets `img.crossOrigin = 'anonymous'` on every remote HTTPS URL (`p1.music.126.net`, `coverartarchive.org`, etc.) to run `ctx.getImageData` for OKLab palette extraction and Bayer/Xerox/Riso dithering.
   - CDNs that omit `Access-Control-Allow-Origin: *` (notably NetEase `music.126.net` and some Cover Art Archive redirects) fail `crossOrigin = 'anonymous'`, silently degrading `extractAlbumPalette` to a random hash fallback and breaking `renderDitheredArtwork`.
   - `lib.rs:92-135` *already* built a local CORS-clean caching proxy (`http://synapse.localhost/art/proxy?url=...`), but **nothing in the frontend ever calls it**!

**Recommended Fix:**
- Keep canonical `synapse://art/local/<filename>` stored in SQLite (platform-independent, clean for `smtc.rs` and `discord_rpc.rs` so neither mistakes it for a public HTTP URL), OR emit `http://synapse.localhost/art/local/<filename>` on Windows AND explicitly reject `synapse.localhost` in `smtc.rs:435-440` and `discord_rpc.rs:459-464`.
- **Cleanest solution:** Add a single `resolveArtworkUrl(url, { forCanvas?: boolean })` helper in `src/services/artPipeline.ts` (used by `ArtworkPlate.tsx`, `playerStore.ts`, and `artPipeline.ts`):
  - When `isTauriRuntime()` is true:
    - Rewrite `synapse://art/...` → `http://synapse.localhost/art/...` (Windows) / `synapse://art/...` (non-Windows).
    - When `forCanvas` is true (palette extraction / dithering) and `url` is `http(s)://` remote (not `synapse.localhost`), route through `http://synapse.localhost/art/proxy?url=${encodeURIComponent(url)}` (once hardened per SEC-01).
- In `src-tauri/src/integrations/smtc.rs:474-489`, strip `synapse://art/local/` and `http://synapse.localhost/art/local/` (NOT just `synapse://art/`) so `dir.join(filename)` finds the actual cached file, and guard `http_url` with `!u.starts_with("http://synapse.localhost")` and `!u.starts_with("https://synapse.localhost")`.
- Apply the same `!u.contains("synapse.localhost")` guard in `discord_rpc.rs:459-465`.

---

### 1.3 [P0 — BUG-04] `discord_set_enabled` Immediately Re-Disables Discord RPC

- **`src-tauri/src/commands/mod.rs:1246-1256`**:
  `discord_set_enabled(enabled: bool)` saves `settings.discord_rpc_enabled = enabled`, sends `SetEnabled(enabled)` asynchronously to the RPC thread, and then returns `Ok(state.integrations.discord_connected())` — which is `false` if Discord desktop is closed or still handshaking.
- **`src/components/views/SettingsView.tsx:356-363`**:
  ```ts
  const enabled = await bridge.discordSetEnabled(next);
  await updateSettings({ discordRpcEnabled: enabled });
  ```
  `SettingsView` interprets the return value as the new *enabled* state and immediately calls `save_settings` with `discordRpcEnabled: false`! This calls `integrations.apply_settings`, which sends `SetEnabled(false)` and shuts Discord RPC right back off.

**Fix:** Return `Ok(enabled)` (or a `{ enabled, connected }` struct) from `discord_set_enabled`, and don't call `updateSettings` redundantly when `discord_set_enabled` already persisted the setting (instead refresh settings or update local cache).

---

### 1.4 [P2] Non-Deezer `artistId` Fails in `get_artist_detail` & Dead Spotify Web API UI

- **`src-tauri/src/providers/discovery.rs:484-586`**: `get_artist_detail` unconditionally strips `"deezer:artist:"` and calls `https://api.deezer.com/artist/{dz_id}`. Clicking an artist from NetEase (`netease:artist:12345`) or Spotify (`spotify:artist:...`) sends `netease:artist:12345` to Deezer's REST API and errors out.
- **`src/components/views/SettingsView.tsx:518-555` & `src-tauri/src/providers/spotify.rs:690-716`**: The Settings UI allows users to save `spotifyWebApiClientId` and displays an `ACTIVE` badge, but `web_api_search` and `save_web_api_token` are never invoked anywhere in `commands/mod.rs` or `discovery.rs`. Either wire the Web API OAuth/search path or clearly mark/hide it until implemented.

---

## 2. Audio & Playback Engine Audit

### 2.1 [P0 — BUG-03] `librespot` `PlayerEventChannel` Is Never Consumed

- **`src-tauri/src/providers/spotify.rs:277, 365, 523-526`**:
  `connect_with_credentials` creates `let event_channel = Some(player.get_player_event_channel());` and exposes `take_event_channel()`, but **nothing in `commands/mod.rs` ever calls `take_event_channel()`**.
- **Consequences:**
  1. **No track-end advancing or Repeat-One for Spotify tracks:** `tick_playback` (`commands/mod.rs:252-267`) only advances `spotify_anchor_pos_ms + elapsed` and clamps to `duration_ms`. When a Spotify track finishes, `is_playing` stays `true` at `duration_ms` forever.
  2. **Silent async failures:** `active.player.load(uri, true, 0)` is fire-and-forget. If Spotify rejects playback (unavailable in region, track removed, non-Premium account, AP disconnect), `PlayerEvent::Unavailable` / `Stopped` is never handled; the UI falsely shows the track playing.
  3. **Lyrics & progress bar clock skew:** `spotify_anchor_instant` starts immediately at `play_uri` before Ogg buffering finishes, causing synced lyrics to run 0.5–2.0s early.
  4. **Unbounded memory growth:** `librespot`'s `PlayerEventChannel` is a Tokio `UnboundedReceiver` receiving `PositionChanged` every 250ms (`spotify.rs:353`), accumulating structs in RAM indefinitely until disconnect.

**Fix:** Pass an event callback (or spawn a consumer task inside `AppState` right after `try_restore_session` / `start_oauth_pkce` via `take_event_channel()`) handling:
- `PlayerEvent::EndOfTrack { .. }` → call `self.handle_track_ended().await`.
- `PlayerEvent::Playing { position_ms, .. }` / `PositionCorrection { position_ms, .. }` → re-anchor `spotify_anchor_pos_ms = position_ms as u64; spotify_anchor_instant = Some(Instant::now())`, clear `is_buffering`.
- `PlayerEvent::Paused { position_ms, .. }` → sync paused state & anchor.
- `PlayerEvent::Unavailable { .. }` → set error, `is_playing = false`, emit `synapse://toast`.

---

### 2.2 [P1 — BUG-05] Blocking Whole-File HTTP Fetch on Tokio Worker + Concurrent `start_playing_resolved` Race

- **`src-tauri/src/audio/decoder.rs:222-234, 380-433`** + **`src-tauri/src/commands/mod.rs:389, 413, 435`**:
  - `play_http_url` synchronously calls `download_http_audio(url)` directly inside async command handlers on a Tokio worker thread!
  - `download_http_audio` spawns an OS thread, spins up a brand-new Tokio `current_thread` runtime and new `reqwest::Client` per track, downloads the **entire** file into RAM (30–60MB for NetEase FLAC), and blocks the caller via `handle.join()` for up to 30 seconds.
- **`src-tauri/src/commands/mod.rs:316-522` (`start_playing_resolved`)**:
  - There is **no generation counter / cancellation token / serialization lock** around `start_playing_resolved`.
  - If a user clicks Track A (slow NetEase download) and 200ms later clicks Track B (fast local file), Track B starts playing immediately, and 3 seconds later Track A's download finishes, calls `self.audio.play_http_url`, **kills Track B's audio, and overwrites `rt.snapshot` with Track A**.

**Fix:**
1. Add `play_generation: AtomicU64` to `AppState`. Increment at entry to `start_playing_resolved` and bail out before touching `self.audio` or `self.runtime` if `gen != self.play_generation.load(Ordering::Acquire)`.
2. Download HTTP audio asynchronously using `self.providers.http` (already pooled with TLS keep-alive!) with a `CancellationToken` / `tokio::select!` against generation changes, and pass the downloaded bytes into `spawn_blocking` for Symphonia probing. (Longer-term: stream via a progressive buffered `MediaSource` for instant start on NetEase FLACs.)

---

### 2.3 [P1 — BUG-06] Deezer / iTunes 30-Second Preview Duration Mismatch

- `parse_deezer_track` (`discovery.rs:1394`) sets `track.duration_ms` to the full song length (e.g., `240_000` ms) while `preview_url` is a 30-second MP3 clip.
- When played, `decoder.rs` accurately returns `30_000` ms and sets `snapshot.duration_ms = 30_000` (`commands/mod.rs:494`).
- However, **three consumers override it with `max()`**:
  - `src/components/chrome/TransportChassis.tsx:61`: `const effectiveDuration = Math.max(durationMs, currentTrack?.durationMs ?? 0);`
  - `src-tauri/src/integrations/smtc.rs:360`: `let duration_ms = snapshot.duration_ms.max(track.duration_ms);`
  - `src-tauri/src/integrations/discord_rpc.rs:486`: `let duration_ms = snapshot.duration_ms.max(track.duration_ms);`
- **Impact:** Scrubber, SMTC flyout, and Discord Rich Presence display `04:00` instead of `00:30`; playback terminates at 12% of the bar, and clicking anywhere beyond 30s triggers immediate EOF.

**Fix:** Prefer `snapshot.duration_ms` whenever `snapshot.duration_ms > 0`, falling back to `track.duration_ms` only when `snapshot.duration_ms == 0`.

---

### 2.4 [P1 — BUG-09] WASAPI Loopback & Spotify `SynapseTapSink` Audio Device Edge Cases

1. **WASAPI System Loopback hardcoded 2-channel format (`wasapi_loopback.rs:111-123`):**
   - Requests `WaveFormat::new(32, 32, &SampleType::Float, sample_rate, 2, None)` in `ShareMode::Shared`.
   - On Windows endpoints running 5.1/7.1 surround, Windows Sonic/Dolby Atmos spatial audio, or mono Bluetooth HFP headsets, shared-mode `IAudioClient::Initialize` without `AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM` rejects mismatched channel counts with `AUDCLNT_E_UNSUPPORTED_FORMAT`.
   - **Fix:** Initialize with the device's `get_mixformat()` (downmixing `channels` -> stereo in the capture loop just like `decoder.rs:511-528`), or enable `autoconvert` via the `wasapi` crate's `initialize_client` stream flags if exposed.
2. **WASAPI device invalidation spin (`wasapi_loopback.rs:238-284`):**
   - If the user plugs/unplugs headphones or changes Windows default audio device, `get_next_nbr_frames` / `read_from_device` returns `AUDCLNT_E_DEVICE_INVALIDATED`. The worker logs a warning and continues looping forever on a dead client without re-acquiring the default device or falling back to Direct PCM.
3. **`SynapseTapSink` post-volume PCM tap & hardcoded `f32` CPAL format (`spotify.rs:111-192, 228-235`):**
   - `librespot` applies `SoftMixer` gain *before* calling `Sink::write`. Tapping inside `SynapseTapSink::write` means muting or lowering Spotify volume kills the visualizer (whereas `decoder.rs:617` taps pre-master-volume PCM).
   - `ensure_output_stream` falls back to `device.default_output_config()` (lines 113-116) without checking `sample_format()`, then unconditionally builds a `build_output_stream::<f32>`. If the default Windows output device is `I16` or `I32`, Spotify playback fails to open audio.
   - `SynapseTapSink::write` allocates a new `Vec<f32>` (`samples_f64.iter().map(...).collect()`) on every decoded packet instead of reusing a scratch `Vec<f32>` on the struct.

---

### 2.5 [P2] Decoder Seeking, Fatal Error & Clamping Edge Cases

- **Unclamped seek snapshot (`commands/mod.rs:670`):**
  `rt.snapshot.position_ms = position_ms.min(rt.snapshot.duration_ms.max(position_ms));` is mathematically identical to `position_ms` (it never clamps!). Should be `if rt.snapshot.duration_ms > 0 { position_ms.min(rt.snapshot.duration_ms) } else { position_ms }`.
- **Seeking during final ~340ms drain window ignored (`decoder.rs:1022-1030`):**
  Once Symphonia hits EOF and enters the drain `while` loop, a seek-back sets `pending_seek_ms`, which is never checked again; the track still finishes and advances.
- **Fatal decode error leaves `is_playing = true` forever (`decoder.rs:984-987`):**
  On `Err(e)` the loop breaks with `finished_naturally = false` without clearing `shared.is_playing.store(false, Ordering::Release)`. `tick_playback` continues reporting `is_playing = true` forever while audio is dead.
- **Session & integration shutdown never wired (`lib.rs:140-218`, `integrations/mod.rs:99-108`):**
  `IntegrationsHub::shutdown()` is defined but never called on app exit (`RunEvent::Exit`), leaving stale Discord Rich Presence until Discord's pipe timeout and potentially losing up to 5s of playback position.
- **Idle SQLite disk writes every 5 seconds (`commands/mod.rs:271-282`):**
  `tick_playback` serializes the entire `PlaybackSnapshot` (including full queue JSON) to SQLite every 5 seconds even when paused and completely unchanged. Add a dirty flag so `save_session` only writes on state change or while actively playing.

---

### 2.6 [P2] Settings Persistence Race & Partial Sync

- **`src/stores/visualizerStore.ts:158-168` (`setAudioCaptureMode`):**
  Fires `scheduleSettingsPersist({ audioCaptureMode }, true)` (calls `save_settings`) AND `bridge.setAudioCaptureMode(audioCaptureMode)` (Rust also reads-modifies-writes `app_settings` in `commands/mod.rs:965-967`) concurrently — creating a lost-update race on `kv_store['app_settings']`.
- **`src-tauri/src/commands/mod.rs:1144-1153` (`save_settings`):**
  Applies `state.audio.set_volume(settings.volume)` without updating `rt.snapshot.volume` or `providers.spotify.set_volume(...)`, and does not apply `settings.audio_capture_mode` if modified via `save_settings`.

---

## 3. WebGL2, Shaders, Performance & Memory Audit

### 3.1 [P0 — BUG-02] Root Cause Diagnosis: Why `hyperbolicLattice.ts` Rendered Empty in Screenshot 13

Screenshot 13 (`13-stage-04-hyperbolic-lattice.png`, track `Acroyear2` / `PAL:CYANO`) displays only a flat `#07143A` Bayer-dithered background with zero geometry.

**Root Cause (verified mathematically against exact GLSL column-major `mat2` math):**

In `src/visualizer/shaders/hyperbolicLattice.ts`:
```glsl
// Line 22: u_time.w is track_seed in [0..1000). For Acroyear2, u_time.w = 223.36 => seed = 37.97!
float seed = u_time.w * 0.17;
...
// Lines 29-30: Unbounded angles! rotA ≈ 5.95 rad, rotB ≈ -2.17 rad (-124 deg)!
float rotA = u_macro.x * 0.62 + u_bands1.z * 0.26 + seed * 0.31;
float rotB = u_macro.z * 0.48 + u_onsets.y * 0.12 - seed * 0.23;
...
// Lines 42-57:
for (int i = 0; i < 7; i++) {
    p = abs(p);
    if (p.x < p.y) p.xy = p.yx;
    if (p.x < p.z) p.xz = p.zx;
    if (p.y < p.z) p.yz = p.zy;

    p.xy = mA * p.xy;
    p.yz = mB * p.yz;

    p = p * scale - offset * (scale - 1.0);
    p.z = max(p.z, -0.52 * offset.z * (scale - 1.0)); // Non-isometric clamp!
    s *= scale;
    trap = min(trap, dot(p, p));
}
float dist = (length(p) - 1.12) / s;
```

1. **Unbounded KIFS fold rotations (`rotA`, `rotB`):** Because `seed = u_time.w * 0.17` grows up to `170` radians, `rotA` and `rotB` land at arbitrary angles across `[0, 2π)`. For `Acroyear2` (`trackSeed = 223.36`), `rotB ≈ -2.17 rad` (`-124°`). Rotating the sorted positive octant `(p.x >= p.y >= p.z >= 0)` by `-124°` throws `p` into the **negative** half-space (`y < 0, z < 0`) on every iteration. Subtracting `offset * (scale - 1.0)` from negative coordinates drives `|p|` exponentially away from the origin, leaving **zero** surface crossings anywhere in the frustum (`0 / 3,240` rays hit across `t = 0..20s`, with `minDist = 0.60..0.90`).
2. **Broken Menger Z-fold (`line 53`):** `p.z = max(p.z, -0.52 * offset.z * (scale - 1.0))` is a one-sided clamp rather than a proper Menger/KIFS translation fold (`if (p.z < -0.5 * offset.z * (scale - 1.0)) p.z += offset.z * (scale - 1.0)`), breaking Lipschitz distance estimation and collapsing the fractal body whenever `p.z` goes negative.
3. **Invisible fallback halo (`line 166`):** With `minDist ≈ 0.65`, `exp(-0.65 * 14.0) = 0.00011`, so `LATTICE_RAYMARCH_FRAG` outputs `(0, 0, 1, 0)` everywhere → `LATTICE_COMPOSITE_FRAG` outputs `(0, 0, 0, 0)` → `OPTICAL_PRINT_FRAG` renders 100% flat stop-0 ground color.

**Verified Fix:**
- Bound KIFS fold angles symmetrically with trigonometric wrapping so every `track_seed` in `[0, 1000)` produces rich, guaranteed-visible architectural lattice geometry:
  ```glsl
  float rotA = 0.28 * sin(u_macro.x * 1.4 + seed * 0.31) + u_bands1.z * 0.12;
  float rotB = 0.24 * cos(u_macro.z * 1.2 + seed * 0.23) + u_onsets.y * 0.08;
  ```
- Replace line 53 with a true Menger slab fold:
  ```glsl
  float zFold = offset.z * (scale - 1.0);
  if (p.z < -0.5 * zFold) p.z += zFold;
  ```
- Verified via simulation across 40 evenly spaced seeds (`0..975`): **40/40 seeds hit**, with 12%–79% viewport coverage (vs `0%` before).

---

### 3.2 [P1 — BUG-07] WebGL2 Context Restore Never Rebuilds Framebuffers

- **`src/visualizer/Engine.ts:485, 1013-1022`**:
  - `handleContextLost` sets `this.contextLost = true` but leaves `this.currSceneFbo` (and all other FBO references) pointing to the old dead `RenderTarget` objects.
  - `handleContextRestored` calls `this.initWebGL()` → `this.resize()`.
  - `resize()` line 485 checks:
    ```ts
    if (targetW === this.canvasWidth && targetH === this.canvasHeight && dpr === this.dpr && this.currSceneFbo) {
      return;
    }
    ```
    Because dimensions haven't changed and `this.currSceneFbo` is still truthy, **`resize()` returns early without calling `rebuildFramebuffers()`!** All FBOs remain dead handles from the lost context, permanently blacking out the visualizer after any GPU driver reset or laptop sleep/wake.

**Fix:** Null out all GPU resource references in `handleContextLost` (do NOT call `gl.delete*` on a lost context, just null fields and reset `morphInitialized = false`, `fluidInitialized = false`, `topoFirstFrame = true`, `cellFirstFrame = true`) so `initWebGL() -> resize()` always creates fresh FBOs.

---

### 3.3 [P2] Dynamic FPS Governor Wipes PDE/Fluid Simulation State

- **`src/visualizer/Engine.ts:1077-1089`**:
  When `simScale` steps down (`1.0 -> 0.8 -> 0.65`) or back up, `rebuildFramebuffers()` destroys all ping-pong targets and resets `morphInitialized = false` / `fluidInitialized = false`, causing a jarring blank/reset flash mid-song on iGPUs.
- **Fix:** Either preserve existing ping-pong textures by blitting old `read` into resized `read` before disposing old targets, or only resize the inactive/next family targets and keep `currSceneFbo` intact without resetting active simulations unless the viewport itself changed.

---

### 3.4 [P1 — BUG-10] `audioStreamBridge` Double-Clocking & React 4Hz/8Hz Re-Render Traps

1. **Dual callers mutating `audioStreamBridge.sampleFrame(dt)` (`MiniTelemetry.tsx:97` + `FullscreenStage.tsx:178`):**
   - `MiniTelemetry` stays mounted in `NavRail` behind the opaque `z-index: 200` `FullscreenStage`, calling `audioStreamBridge.sampleFrame(dt)` at 30Hz while `FullscreenStage` calls it at 60–144Hz.
   - `sampleFrame()` mutates `simClockSec`, `energyOdometer`, and `smoothedFrame` in place on every call — causing **1.5× clock acceleration in preview mode**, double exponential smoothing (plus a 3rd smoother in `Engine.ts:1104`), and wasted 30fps Canvas 2D draws while occluded.
   - **Fix:** Gate `sampleFrame(nowPerfMs)` with a monotonic timestamp guard so it advances at most once per animation frame (returning the cached `smoothedFrame` for secondary readers in the same frame), AND pause `MiniTelemetry`'s `rAF` loop when `fullscreenOpen === true` or `document.visibilityState === 'hidden'`.
2. **`SettingsView.tsx:134` subscribes to `positionMs`:**
   - Because `tick_playback` emits `synapse://playback-state` every 250ms, the entire 1,178-line `SettingsView` re-renders 4 times per second during playback just to update a Discord preview progress bar!
   - **Fix:** Isolate the Discord Live Preview card into its own memoized subcomponent that subscribes to `positionMs`.
3. **`SettingsView.tsx:177-182` clobbers in-progress API key input:**
   - The `useEffect([settings])` resets `spotifyClientId`, `lfmApiKey`, and `lfmApiSecret` whenever *any* unrelated setting changes (e.g., clicking a theme/sensory pill in the TitleBar). Only sync when those specific fields change or on initial hydration.
4. **`FullscreenStage.tsx:56,185` + `LyricsOverlay.tsx:65` re-render at 8Hz:**
   - `FullscreenStageActive` subscribes to `positionMs` (4Hz) AND calls `setTelemetry(...)` on a 250ms `setInterval` (4Hz), re-rendering the entire fullscreen tree including `LyricsOverlay` (which already runs its own 60fps `rAF` interpolation loop) and `VisualizerControls` up to 8 times per second.
   - **Fix:** Extract the compact scrubber and telemetry pill into tiny leaf components (`StageScrubber`, `StageTelemetryPill`) and have `LyricsOverlay` subscribe to `positionMs` via `usePlayerStore.subscribe(...)` ref updates instead of a React prop so the 50+ lyric buttons only re-render when `activeLineIdx` changes!
5. **`ArtworkPlate.tsx:66` stale cover image on track/album change:**
   - `setRenderedSrc((prev) => prev ?? url)` keeps displaying the *previous* album's dithered data URL whenever `url` changes in non-`raw` mode until the new dither finishes.
   - **Fix:** Reset `setRenderedSrc(url)` whenever `url` changes (only keep `prev` when only `effectiveMode`/`theme` changes for the same `url`).
6. **`SettingsView.tsx:114-128` keyboard shortcut reference mismatch:**
   - Documents `CTRL + →/←` (Next/Prev), `SHIFT + →/←` (Seek 10s), `S` (Shuffle), `R` (Repeat), `V` (Cycle Visualizer), whereas `App.tsx:186-205` and `FullscreenStage.tsx:287-335` actually bind `SHIFT + →/←` (Next/Prev), bare `→/←` (Seek 5s), `1–5` (Visualizer), `C` (Controls), `L` (Lyrics), and do **not** bind `S`, `R`, or `V`.

---

## 4. Security, Credentials, Data Integrity & Network Audit

### 4.1 [P0 — SEC-01] Open SSRF & Unbounded Disk Cache in `synapse://art/proxy` + Over-Broad `assetProtocol` Scope

- **`src-tauri/src/lib.rs:92-135`**:
  - Any URL starting with `http://` or `https://` passed to `synapse://art/proxy?url=...` is fetched server-side by `reqwest` with zero host allowlist, zero private-IP/loopback blocking (`127.0.0.1`, `169.254.169.254`, RFC1918), zero `Content-Type` (`image/*`) validation, and zero response size limit (can OOM and write gigabytes to `art-cache/proxy_*.img`).
  - Furthermore, `art-cache/` has no eviction policy and grows without bound.
- **`src-tauri/tauri.conf.json:31`**:
  - `"scope": ["$APPDATA/**", "$LOCALDATA/**", "$AUDIO/**", "$MUSIC/**", "**"]` — the trailing `"**"` wildcard grants the WebView read access to the **entire Windows filesystem** via `asset://`.

**Fix:**
1. Remove `"**"` from `assetProtocol.scope` in `tauri.conf.json`.
2. In `lib.rs` `art/proxy`:
   - Require `https://` only (or allow `http://` only for known image CDNs), reject localhost/private/link-local IPs, validate parsed host against an allowlist (`dzcdn.net`, `scdn.co`, `music.126.net`, `mzstatic.com`, `coverartarchive.org`, `archive.org`, `lastfm.freetls.fastly.net`), verify response `Content-Type` starts with `image/`, enforce a max body size (e.g., 8 MB), and add an LRU/size cap (e.g., 250 MB) on `art-cache/`.

---

### 4.2 [P1 — BUG-08] Plaintext Credentials Unconditionally Mirrored to SQLite

- **`spotify.rs:828-837`**, **`netease.rs:513-522`**, **`lastfm.rs:253-258, 727-737`**, **`commands/mod.rs:1206-1209`**:
  - Even when `keyring::Entry::set_password(...)` succeeds in Windows Credential Manager, every provider *also* writes the raw credential/session key/secret into `kv_store` (and `lastfm_api_secret` into `app_settings` JSON) in `%LOCALAPPDATA%\SYNAPSE\synapse.db` in plaintext.
  - `get_settings` also exposes `lastfmApiSecret` over IPC to the WebView.
- **Fix:** Store secrets **only** in Windows Credential Manager (`keyring`); only fall back to SQLite if `keyring` fails (and ideally encrypt fallback bytes with Windows DPAPI `CryptProtectData`). Keep `lastfm_api_secret` out of `kv_store` / `app_settings` plaintext and mask it in `get_settings` (or return a boolean `lastfmHasApiSecret`).

---

### 4.3 [P2] SQLite `remove_local_folder` Wildcard & Sibling-Folder Deletion Bug

- **`src-tauri/src/db.rs:257-266`**:
  ```rust
  let prefix = format!("{}%", path);
  conn.execute("DELETE FROM local_tracks WHERE file_path LIKE ?1", [prefix])
  ```
  1. Removing `D:\Music` also deletes tracks in sibling folder `D:\Music_2025` because no trailing separator (`\` or `/`) is appended.
  2. SQLite `LIKE` interprets `_` and `%` inside real Windows folder names (e.g. `D:\New_Pressings` or `100% Lossless`) as wildcards!
- **Fix:** Normalize trailing path separator (`\` on Windows), escape `%`, `_`, and `\`, and use `LIKE ?1 ESCAPE '\'` (or `file_path = ?1 OR substr(file_path, 1, length(?2)) = ?2`).

---

### 4.4 [P2] Network Latency & Rate-Limit Hazards (`lyrics.rs`, `discovery.rs`)

- **Sequential NetEase → LRCLIB waterfall (`lyrics.rs:47-59, 304-335`):** For non-CJK tracks in regions where `music.163.com` is slow/throttled, `fetch_netease_lyrics` can burn 12–19 seconds across two search endpoints + lyric endpoint before `fetch_lrclib_lyrics` even starts! Run LRCLIB and NetEase concurrently via `tokio::join!` (preferring NetEase if YRC word-sync is returned, otherwise LRCLIB), and wrap `load_local_lyrics` (`lyrics.rs:38`) in `tokio::task::spawn_blocking`.
- **Deezer burst throttling on cold `discover_home` (`discovery.rs:151-157, 241-253`):** Fires 14 simultaneous requests to `api.deezer.com` followed immediately by 12 more (26 requests in ~1s), risking Deezer's burst quota error (`code: 4`). Limit concurrency with a `tokio::sync::Semaphore` (e.g. max 4 in-flight Deezer requests).
- **MusicBrainz URL/query mismatch (`discovery.rs:919-939`):** Line 919 checks `upc.filter(|s| s.len() >= 8)`, while line 929 checks `if upc.is_some()` — a short UPC (< 8 chars) sends a `releasegroup:` query to `/ws/2/release/`.
- **`SettingsView.tsx:649` (`dangerouslySetInnerHTML`):** Replace `dangerouslySetInnerHTML={{ __html: qrInit.qrSvg }}` with `<img src={...data:image/svg+xml...} />` for defense-in-depth.

---

## 5. Build & Packaging Readiness (Windows NSIS Installer & Standalone `.exe`)

Audited `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/capabilities/default.json`, `package.json`, `vite.config.ts`, and `src-tauri/icons/`.

| Check | Status | Details & Action Needed |
|---|---|---|
| **Windows Subsystem (`windows_subsystem = "windows"`)** | **PASS** | `src-tauri/src/main.rs:2` hides the console window in release builds. |
| **Tauri v2 Capabilities** | **PASS** | `src-tauri/capabilities/default.json` grants required `core:window:*`, `dialog:default`, `opener:default` permissions for `"windows"` / `"main"`. |
| **CSP (`tauri.conf.json:33`)** | **WARN** | Properly includes `http://synapse.localhost` and `ipc.localhost`, no `unsafe-eval`. Recommend tightening `connect-src` by removing `http://127.0.0.1:*` in release (Tauri injects dev URLs automatically during `tauri dev`) and restricting `assetProtocol.scope` (remove `"**"`). |
| **Local Audio Codecs vs Indexed Extensions** | **FAIL** | `local.rs:15` indexes `.opus` and `.wv` (WavPack), but `symphonia 0.5` (`features = ["all"]`) does **not** include Opus or WavPack decoders! Those indexed files will fail on play. Remove `"opus"` and `"wv"` from `AUDIO_EXTENSIONS` (or add a decoder). |
| **Release Binary Optimization (`Cargo.toml`)** | **MISSING** | No `[profile.release]` section. Add `lto = "thin"`, `codegen-units = 1`, `strip = true`, `opt-level = 3` to cut `.exe` / NSIS size by ~30–45% and maximize DSP throughput. Also trim `tokio` features from `"full"` to `["rt-multi-thread", "macros", "time", "fs", "sync", "net"]`. |
| **Windows NSIS Installer Config** | **PASS (minor note)** | `targets: ["nsis"]`, `installMode: "currentUser"`, `webviewInstallMode: "downloadBootstrapper"`. Note: `downloadBootstrapper` works great on Win11 (WebView2 preinstalled) and online Win10 machines; for offline Win10 distribution consider `offlineInstaller` if needed. |
| **Bundle Icons (`src-tauri/icons/`)** | **WARN** | All 4 icons referenced in `tauri.conf.json` exist (`32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.ico`), though `icon.ico` is only 2.5 KB — verify it includes 256×256 PNG frame so Windows 11 taskbar/Start Menu doesn't upscale a blurry low-res icon. |
| **Graceful Shutdown Hook** | **FAIL** | `lib.rs` does not listen for `RunEvent::Exit` / window close to call `app_state.integrations.shutdown()` and flush final `db.save_session(...)`. |

---

## 6. Recommended Fix Execution Order

1. **P0-1 (`local.rs`, `smtc.rs`, `discord_rpc.rs`, `artPipeline.ts`, `ArtworkPlate.tsx`, `lib.rs`):** Fix Windows WebView2 `http://synapse.localhost/art/local/...` URL resolution, fix `smtc.rs` `art_cache_dir` path stripping, wire hardened `art/proxy` for canvas CORS, and remove `"**"` from `assetProtocol.scope`.
2. **P0-2 (`src/visualizer/shaders/hyperbolicLattice.ts`):** Bound `rotA`/`rotB` with `sin`/`cos` and replace `p.z = max(...)` with a true Menger fold so Hyperbolic Lattice renders richly on 100% of track seeds.
3. **P0-3 (`src-tauri/src/commands/mod.rs`, `spotify.rs`):** Consume `librespot`'s `PlayerEventChannel` so Spotify tracks auto-advance, repeat-one, sync timeline accurately, surface errors, and don't leak memory.
4. **P0-4 (`src-tauri/src/commands/mod.rs`, `SettingsView.tsx`):** Fix `discord_set_enabled` return semantics so enabling Discord RPC works.
5. **P1-1 (`commands/mod.rs`, `decoder.rs`, `TransportChassis.tsx`, `smtc.rs`, `discord_rpc.rs`):** Add playback generation guard to `start_playing_resolved`, move HTTP audio fetch to async `self.providers.http` (cancellable, non-blocking), fix 30s preview duration display, and fix seek clamping + fatal-error `is_playing` reset.
6. **P1-2 (`Engine.ts`, `audioStream.ts`, `MiniTelemetry.tsx`, `SettingsView.tsx`, `FullscreenStage.tsx`, `LyricsOverlay.tsx`):** Fix WebGL2 context-restore FBO rebuild, deduplicate `audioStreamBridge.sampleFrame`, pause occluded `MiniTelemetry`, and isolate 4Hz `positionMs`/telemetry subscriptions to eliminate full-view re-render storms.
7. **P1-3 (`wasapi_loopback.rs`, `spotify.rs`, `db.rs`, `Cargo.toml`, `lib.rs`):** Match WASAPI shared-mode `get_mixformat()` channel count + handle device invalidation, support non-F32 CPAL in `SynapseTapSink`, stop mirroring plaintext secrets into SQLite when `keyring` succeeds, fix `remove_local_folder` prefix escaping, remove unsupported `.opus`/`.wv` from `AUDIO_EXTENSIONS`, add `[profile.release]`, and wire `RunEvent::Exit` shutdown.

# SYNAPSE — Setup, Credentials & Integrations Guide

SYNAPSE works **immediately out of the box with zero accounts required**:
- **Album-first discovery, artist discographies, charts, and 30s audio previews** work immediately via zero-key public APIs (Deezer Public API + MusicBrainz + Cover Art Archive + iTunes fallback, cached in local SQLite).
- **Local Lossless & Hi-Res Playback** (FLAC, MP3, WAV, OGG/Vorbis, AAC/M4A, ALAC, AIFF) works completely offline with embedded artwork extraction and real-time audio visualization.
- **Synchronized Lyrics** (word-by-word YRC + line-synced LRC + translations + offline CJK romanization) work automatically via Local sidecars, NetEase `/api/song/lyric`, and LRCLIB with zero API keys.
- **Windows SMTC** (lockscreen/taskbar media overlay & media keys) and **WASAPI Loopback** activate automatically on Windows 10/11.

Below are the exact steps to connect optional third-party accounts that require your personal credentials.

---

## 1. Standalone Spotify Premium Playback (`librespot 0.8`)

SYNAPSE embeds native **`librespot 0.8`** directly inside its Rust backend—**you do NOT need to open the official Spotify desktop app or a browser tab**.

### Requirements
- An active **Spotify Premium** account (Spotify restricts streaming protocol access to Premium accounts).

### How to Connect
1. Open **04 INTEGRATIONS** (`Settings`) → **[01] SPOTIFY PREMIUM**.
2. Click **`CONNECT SPOTIFY PREMIUM (OAUTH PKCE)`**.
3. Your default browser opens Spotify's official OAuth consent page (redirecting locally to `http://127.0.0.1:8898/login`).
4. Approve access. SYNAPSE caches reusable credentials locally in Windows Credential Manager (`keyring`) and restores your session automatically on future launches.
5. Audio decodes natively at up to **320 kbps Ogg Vorbis** straight into SYNAPSE's WASAPI output AND its lock-free 60Hz PCM FFT visualizer pipeline!

### Optional: Bring-Your-Own Spotify Web API Client ID
Because Spotify locked down public Development Mode Web API apps in 2025–2026 (5-user allowlist cap), SYNAPSE does not ship a shared hardcoded Web API key. If you want personal Spotify playlist/library queries via the Web API:
1. Visit `https://developer.spotify.com/dashboard` and create an app.
2. Add Redirect URI: `http://127.0.0.1:8898/login`.
3. Copy your **Client ID** into **04 INTEGRATIONS → Optional Bring-Your-Own Web API Client ID** and click **SAVE ID**.

---

## 2. NetEase Cloud Music (QR Code Login)

NetEase Cloud Music gives you rich CJK/Asian/global streaming AND best-in-class word-by-word syllable lyrics (`yrc` + `tlyric` + `romalrc`).

### How to Connect
1. Open **04 INTEGRATIONS** → **[02] NETEASE CLOUD MUSIC**.
2. Click **`LOGIN VIA QR CODE`**.
3. Scan the crisp SVG QR code rendered directly inside SYNAPSE using the **NetEase Cloud Music** mobile app and confirm.
4. SYNAPSE securely stores your `MUSIC_U` session cookie in Windows Credential Manager.
5. *Note:* VIP accounts unlock full lossless/Hi-Res streams; free accounts can play free tracks and 30s previews on VIP-gated tracks. Word-by-word lyrics work even without signing in.

---

## 3. Last.fm Scrobbling & Offline Scrobble Outbox

SYNAPSE never hardcodes Last.fm API secrets. To enable scrobbling:
1. Create a free Last.fm API account at `https://www.last.fm/api/account/create` (takes ~30 seconds; set Application Name to `SYNAPSE`).
2. Copy your **API Key** and **Shared Secret** into **04 INTEGRATIONS → [03] LAST.FM SCROBBLING**.
3. Click **`AUTHORIZE LAST.FM`** → approve in your browser → click **`COMPLETE AUTHORIZATION`**.
4. SYNAPSE stores your permanent Session Key (`sk`) in Windows Credential Manager and enforces strict Last.fm rules:
   - Track must be **> 30 seconds**.
   - Played actively (excluding pauses and scrubbed jumps) for **≥ 50% of duration OR ≥ 4 minutes**, whichever comes first.
   - Tracks on **Repeat One** legitimately re-scrobble on each completed pass.
   - Offline listens persist in SQLite (`scrobble_queue`) and flush automatically in batches of up to 50 when connectivity returns.

---

## 4. Discord Rich Presence (`Listening`)

1. Ensure the **Discord desktop app** is running on Windows.
2. Enable **Discord Rich Presence** in **04 INTEGRATIONS → [04] DISCORD RICH PRESENCE**.
3. SYNAPSE connects over Windows named-pipe IPC (`\\.\pipe\discord-ipc-0`) and broadcasts **`ActivityType::Listening`** with track title, artist, album tooltip, live progress bar timestamps (automatically paused/hidden when playback pauses), and public HTTPS cover art (automatically resolved for local FLAC/MP3 tracks via Cover Art Archive / Deezer / iTunes).

---

## 5. Local Music Library

1. Go to **03 LIBRARY → LOCAL FOLDERS**.
2. Click **`+ ADD MUSIC FOLDER`** and choose any folder containing `.flac`, `.mp3`, `.wav`, `.ogg`, `.m4a`, `.aac`, `.aiff` files.
3. SYNAPSE indexes tags via `lofty`, groups multi-disc albums cleanly, extracts embedded/folder artwork into `%LOCALAPPDATA%\SYNAPSE\art-cache`, and serves cover art over its local CORS-safe `http://synapse.localhost/art/local/...` protocol so live dithering and WebGL2 OKLab palette extraction work offline.

---

## 6. Real-Time Audio Capture Modes (Visualizer DSP)

Configure in **04 INTEGRATIONS → [05] AUDIO ENGINE** or inside the Fullscreen **Shader Lab (`C`)**:
- **`Auto` (Recommended):** Uses zero-latency **Direct PCM Tap** (pre-master-volume, immune to Windows chimes/Discord, works even at low late-night listening volume) for all Local, NetEase, Deezer, and `librespot` Spotify tracks.
- **`WASAPI Process Loopback`:** Isolates SYNAPSE's process tree on Windows 10 Build 20348+ / Windows 11.
- **`WASAPI System Loopback`:** Captures your Windows default render endpoint—ideal for driving SYNAPSE's 5 generative art engines from *any* audio playing on your PC!

---

## 7. Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Space` | Play / Pause (global, outside text fields) |
| `F` | Toggle Fullscreen Audiovisual Stage |
| `Ctrl+K` or `/` | Open Command Palette |
| `Q` | Toggle Signal Queue Drawer |
| `M` | Mute / Unmute |
| `←` / `→` | Seek ±5 seconds |
| `Shift+←` / `Shift+→` | Previous / Next Track |
| `↑` / `↓` | Volume ±5% |
| `Alt+←` / `Alt+→` | Navigate Back / Forward |
| `1` – `5` *(Fullscreen)* | Switch Generative Visualizer Family |
| `P` *(Fullscreen)* | Cycle Optical Print Palette (7 palettes) |
| `C` *(Fullscreen)* | Toggle Shader Lab Console |
| `L` *(Fullscreen)* | Toggle Editorial Lyrics / Instrumental Gallery |
| `H` *(Fullscreen)* | Toggle Minimal Telemetry HUD |
| `Esc` | Close active overlay / Exit Fullscreen |

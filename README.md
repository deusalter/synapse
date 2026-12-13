<a id="top"></a>
<div align="center">

<img src="assets/icon.svg" width="88" alt="Synapse icon" />

# Synapse

**A music player that treats every album like a gallery piece.**

Spotify, NetEase and your local FLAC library in one native app for Windows and macOS, with a live generative visualizer, word-synced lyrics, and six complete visual worlds.

<p>
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-0C0B16?style=flat-square&logo=windows11&logoColor=E8A23C" alt="Windows 10 | 11" />
  <img src="https://img.shields.io/badge/macOS-13%2B-0C0B16?style=flat-square&logo=apple&logoColor=E8A23C" alt="macOS 13+" />
  <img src="https://img.shields.io/badge/Tauri-2-0C0B16?style=flat-square&logo=tauri&logoColor=E8A23C" alt="Tauri 2" />
  <img src="https://img.shields.io/badge/Rust-audio%20core-0C0B16?style=flat-square&logo=rust&logoColor=E8A23C" alt="Rust" />
  <img src="https://img.shields.io/badge/React-19-0C0B16?style=flat-square&logo=react&logoColor=E8A23C" alt="React 19" />
  <img src="https://img.shields.io/badge/WebGL2-visualizer-0C0B16?style=flat-square&logo=webgl&logoColor=E8A23C" alt="WebGL2" />
  <img src="https://img.shields.io/badge/license-MIT-0C0B16?style=flat-square&logoColor=E8A23C" alt="MIT license" />
</p>

<p>
  <a href="https://github.com/deusalter/synapse/releases/latest"><b>Download</b></a> ·
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

<img src="docs/media/hero.png" alt="Synapse visualizer with word-synced lyrics" width="100%" />

</div>

## Why Synapse

Most players are a list of files with a play button, or a web app locked to one service. Synapse is built around the album: big art, a record-shelf library, a fullscreen stage that turns whatever is playing into a living print, and lyrics that move with the song. It's a native Tauri binary, so it starts fast and stays light.

- **One library, every source.** Play local lossless files, stream Spotify Premium inside the app (no Spotify client needed), log in to NetEase with a QR code, or browse a zero-login catalog the moment you install.
- **A visualizer worth leaving on.** Five real-time GPU shader families react to the music, dithered through an optical print pass and tinted by the album's own colors.
- **Lyrics that feel like part of the song.** Syllable-synced karaoke sweep, expressive motion presets, five text styles, translations in your language, and romanization for Japanese, Chinese and Korean.
- **It actually counts.** Spotify plays show up in your Recently played and Wrapped, Last.fm scrobbles follow the official rules, and Discord and the Windows media overlay always know what's playing.

## Features

### Listening
- **Local library:** FLAC, ALAC, WAV, AIFF, MP3, OGG and AAC with embedded art; drag folders straight in.
- **Spotify Premium:** full 320 kbps streams through an embedded librespot engine; your saved albums, liked songs and playlists sync automatically; a Spotify Home row on Discover shows your Made For You mixes.
- **NetEase Cloud Music:** in-app QR login, streaming, and word-by-word lyrics.
- **Discover without an account:** charts, artist discographies and album pages from public catalogs. Save an album and Synapse quietly matches it to Spotify.
- **Smart playback.** For catalog tracks, Synapse looks for a matching local lossless file, then Spotify, then a local lossy file. Change the order in **Settings → Playback**. Tracks you select directly from a provider stay on that provider.
- **Playback details.** Click the source badge to see which recording source was chosen, the audio format and the output device. **Settings → Connections → Spotify → Test connection** checks sign-in, search and stream access without playing audio.

### Albums and discovery
- **Editions.** Search and Library group matching releases. Open the edition selector on an album to compare recordings, choose a preferred copy or separate an unrelated release.
- **Liner notes.** Click the cover to open the booklet with the album’s track list. Album credits from Wikipedia can appear while MusicBrainz looks up your edition. Browse track credits, recording sessions, scans and album history where available. Click a musician or producer to find more of their records. Refresh keeps the current pages open.
- **Personal shelves.** Discover offers unfinished albums, overlooked tracks, old favorites, unplayed saves, related contributors and a daily album pick. Sounds Like This analyzes short samples of your local files on this device.
- **Listening Ledger.** Discover shows monthly recaps and measured listens. Plays under five seconds are shown separately. Earlier versions recorded starts only, so the ledger begins with your first measured play.

### Everyday listening
- **Up Next.** Press **Q** to see the play order. Shuffle individual tracks or whole albums. Play Next stays first. Previous follows playback history. Press **Ctrl+Z** in the drawer to undo a queue change.
- **Mini player and lyrics window.** Use the title bar buttons. Press **L** to switch between the two or **Esc** to restore the full window. Resize the mini player to change its shape.
- **Audio controls.** In **Settings → Playback**, select an output, choose resampling quality, save headphone EQ profiles and enable track or album normalization. A Spotify normalization change applies on reconnect. Optional WASAPI exclusive mode falls back to shared output when necessary. Local files can transition without a gap.
- **Sleep timer and privacy.** The sleep timer fades over the last 30 seconds. Private listening suspends new history, saved playback sessions, Discord presence, Windows media details, Last.fm scrobbling and optional Spotify play reports. Streaming and metadata requests still reach their providers. The current queue remains available when you turn private mode off.
- **Library tools.** Import M3U, M3U8 or JSON under Library → Playlists. Open a playlist to export M3U8 or JSON. Library → Local controls automatic checks for changed files.
- **System controls.** Configure global shortcuts in **Settings → Shortcuts**. **Settings → System** contains offline checks, a local playback error log and signed update checks. You choose when to install an update.

### The stage
- **Fullscreen visualizer (<kbd>F</kbd>)** with five shader families: Morphogenesis, Topography, Synaptic Fluid, Hyperbolic Lattice and Cellular Strata.
- **Album-aware palettes:** colors are pulled from the cover art, or pick one of six print palettes and dither styles in the Settings panel (<kbd>C</kbd>).
- **Settles when you do:** after a few seconds the controls step aside and the song moves into a centered spread of cover and lyrics. A small dock with playback and volume appears when you reach for it.
- **Instrumental mode:** no lyrics means no empty boxes; the art gets the whole screen.

### Lyrics
- Syllable-synced lyrics from local `.lrc`/`.ttml`, NetEase and LRCLIB, with per-track timing nudges.
- Text styles (Ink, Glow, Outline, Riso, Plate), motion presets from Still to Kinetic, and a choice of lyric fonts.
- Translations into your language, and offline romanization.

### Make it yours
- **Six visual worlds:** Art-Flood Tapestry (default), Nous Pixel OS, WipEout / tDR Y2K, Hardware Deck, Acid Risograph and Prismatic Dither. Each one changes the layout, type and transport deck, not just the colors.
- Per-theme fonts, custom accent palettes, artwork filters (Original, Bayer, Xerox, Risograph) and a texture dial.

### Connected
- **Spotify listening history:** plays of 30 seconds or more count toward Recently played, stats and Wrapped (you can turn this off).
- **Last.fm:** one-click browser login and scrobbling with an offline queue.
- **Discord Rich Presence**, **Windows media overlay** and hardware media keys.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/media/home.png" alt="Discover" /><br /><sub><b>Discover</b>: charts, new releases and your Spotify Home mixes</sub></td>
    <td width="50%"><img src="docs/media/album.png" alt="Album page" /><br /><sub><b>Album page</b>: tracklist, formats and one-click queueing</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/media/stage-lyrics.png" alt="Visualizer with controls" /><br /><sub><b>Stage</b>: live shader, synced lyrics and the theme's transport deck</sub></td>
    <td width="50%"><img src="docs/media/stage-instrumental.png" alt="Instrumental stage" /><br /><sub><b>Instrumental</b>: the art takes the whole screen</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/media/queue.png" alt="Queue drawer" /><br /><sub><b>Up Next</b>: the queue takes its colors from the album</sub></td>
    <td width="50%"><img src="docs/media/customize.png" alt="Customize settings" /><br /><sub><b>Customize</b>: worlds, fonts, palettes and textures</sub></td>
  </tr>
</table>

<details>
<summary><b>The six visual worlds</b></summary>
<br />

| | |
| :-: | :-: |
| <img src="docs/media/world-art-flood.png" alt="Art-Flood Tapestry" /><br /><sub>Art-Flood Tapestry (default)</sub> | <img src="docs/media/world-nous-os.png" alt="Nous Pixel OS" /><br /><sub>Nous Pixel OS</sub> |
| <img src="docs/media/world-tdr-y2k.png" alt="WipEout / tDR Y2K" /><br /><sub>WipEout / tDR Y2K</sub> | <img src="docs/media/world-te-deck.png" alt="Hardware Deck" /><br /><sub>Hardware Deck</sub> |
| <img src="docs/media/world-acid-riso.png" alt="Acid Risograph" /><br /><sub>Acid Risograph</sub> | <img src="docs/media/world-prismatic.png" alt="Prismatic Dither" /><br /><sub>Prismatic Dither</sub> |

</details>

## Getting started

### Download

**Windows:** grab the latest installer from **[Releases](https://github.com/deusalter/synapse/releases/latest)** and run `SYNAPSE_<version>_x64-setup.exe`. No admin rights needed. The app isn't code-signed yet, so Windows SmartScreen will warn you: choose **More info → Run anyway**.

**macOS:** download `SYNAPSE_<version>_universal.dmg` from the **[Mac release](https://github.com/deusalter/synapse/releases/tag/v0.1.0-beta-mac)**, open it and drag SYNAPSE into Applications. The app isn't notarized, so macOS blocks the first launch. Open **System Settings → Privacy & Security** and choose **Open Anyway** (on macOS 15 and later, right-click → Open no longer gets around it), or run this in Terminal:

```sh
xattr -dr com.apple.quarantine /Applications/SYNAPSE.app
```

WASAPI exclusive mode and system-audio loopback capture are Windows-only.

### Requirements
- Windows 10 (2004 or later) or Windows 11, with the WebView2 runtime (preinstalled on Windows 11)
- macOS 13 Ventura or later, on Apple Silicon or Intel
- For building: Rust stable and Node.js 22+, plus the Visual Studio 2022 C++ build tools (MSVC) on Windows or the Xcode Command Line Tools on macOS

### Build from source

```powershell
git clone https://github.com/deusalter/synapse.git
cd synapse
npm install
npm run tauri dev
```

To produce a standalone build and an installer:

```powershell
npm run tauri build
```

The app lands in `src-tauri/target/release/synapse.exe` and the installer in `src-tauri/target/release/bundle/nsis/`. On a Mac, the same command builds `SYNAPSE.app` and a `.dmg` under `src-tauri/target/release/bundle/`.

Run `npm run test:unit` for frontend unit tests and `cargo test --locked --manifest-path src-tauri/Cargo.toml` for the native suite. After `npm run build`, the offline UI tests are `node tests/visual/collection.mjs`, `node tests/visual/compact-modes.mjs` and `node tests/visual/playback-reliability.mjs`.

For maintainers, [signed Windows releases](docs/WINDOWS_RELEASES.md) covers update signing and publication, and [macOS builds](docs/MACOS_RELEASES.md) covers the CI-built Mac app.

### Connect your services
Open **Settings → Connections** to link Spotify Premium, NetEase, Last.fm and Discord, and **Settings → Playback** to add local folders. Spotify and NetEase log in through your browser or a QR code; nothing else needs an API key. Last.fm needs an API key, either baked in at build time or pasted in Settings; see [docs/SETUP_AND_CREDENTIALS.md](docs/SETUP_AND_CREDENTIALS.md).

## Keyboard shortcuts

| Anywhere | | On the stage | |
| :-- | :-- | :-- | :-- |
| <kbd>Space</kbd> | Play / pause | <kbd>1</kbd>–<kbd>5</kbd> | Switch shader family |
| <kbd>Ctrl</kbd> <kbd>K</kbd> | Command palette | <kbd>P</kbd> | Cycle palette |
| <kbd>/</kbd> | Search | <kbd>C</kbd> | Visualizer settings |
| <kbd>F</kbd> | Open the stage | <kbd>L</kbd> / <kbd>T</kbd> / <kbd>R</kbd> | Lyrics / translations / romanization |
| <kbd>F11</kbd> | Fullscreen window | <kbd>H</kbd> | Hide or show the controls |
| <kbd>Q</kbd> | Up Next queue | <kbd>M</kbd> | Mute |
| <kbd>←</kbd> <kbd>→</kbd> | Seek 5 s | <kbd>Esc</kbd> | Back to the library |
| <kbd>Shift</kbd> <kbd>←</kbd> <kbd>→</kbd> | Previous / next track | | |
| <kbd>Alt</kbd> <kbd>←</kbd> <kbd>→</kbd> | Back / forward | | |
| <kbd>↑</kbd> <kbd>↓</kbd> | Volume ±5% | | |

## How it works

Synapse is a Tauri 2 app: a Rust core does the audio, and a React 19 front end draws everything else.

- **Audio:** `symphonia` decodes local and HTTP streams, `librespot` handles Spotify, and `cpal` plays it all through WASAPI on Windows and Core Audio on macOS. Raw PCM is tapped before the volume stage into a lock-free ring buffer.
- **Analysis:** a 60 Hz DSP thread runs dual-resolution FFTs, onset detection and harmonic/percussive separation, and ships a compact uniform block to the GPU every frame.
- **Visuals:** a WebGL2 engine renders the shader families and a shared print post-pass (pixelation, Bayer, blue-noise and Atkinson dithering, OKLab palette quantization).
- **Data:** SQLite in WAL mode caches metadata, art and lyrics in `%LOCALAPPDATA%\SYNAPSE` (`~/Library/Application Support/SYNAPSE` on macOS); nothing leaves your machine except calls to the services you connect.

More detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/CONTRACTS.md](docs/CONTRACTS.md).

<details>
<summary><b>Repository layout</b></summary>

```text
src/
  components/
    chrome/       title bar, sidebar, transport, command palette, queue
    fullscreen/   the stage, lyrics engine, visualizer settings
    views/        discover, album, artist, search, library, settings
  services/       Tauri bridge, art pipeline, fonts
  stores/         zustand stores (player, navigation, theme, visualizer)
  visualizer/     WebGL2 engine, shader families, print post-pass
src-tauri/src/
  audio/          decoder, DSP, WASAPI loopback
  commands/       IPC commands and playback orchestration
  integrations/   lyrics, translation, Last.fm, Discord, SMTC
  providers/      local library, discovery catalog, Spotify, NetEase
  db.rs           SQLite schema and caches
```
</details>

## FAQ

**Do I need Spotify Premium?**
No. You can play local files, use NetEase and browse Discover without Spotify Premium. Premium enables full Spotify streams. If a full recording is unavailable, you can choose **Play preview** when the listing has a clip. Synapse never starts a preview automatically.

**Do my plays count on Spotify?**
Yes, for tracks streamed through Spotify, once you've listened for 30 seconds. Synapse reports them the way Spotify's own desktop app does. It's unofficial, so you can switch it off in **Settings → Connections**.

**Is it Windows only?**
No. There are builds for Windows 10 and 11 and for macOS 13 or later (Apple Silicon and Intel). WASAPI exclusive mode, system-audio loopback capture and the Windows media overlay are Windows-only.

**Why not Electron?**
Tauri uses the system WebView and a Rust core, so the app is a fraction of the size and memory, and audio never leaves native code.

## Acknowledgements

[librespot](https://github.com/librespot-org/librespot) · [symphonia](https://github.com/pdeljanov/Symphonia) · [cpal](https://github.com/RustAudio/cpal) · [Tauri](https://tauri.app) · [LRCLIB](https://lrclib.net) · [MusicBrainz](https://musicbrainz.org) · [Cover Art Archive](https://coverartarchive.org)

Synapse isn't affiliated with Spotify, NetEase or Last.fm. Spotify playback needs a Premium account.

## License

[MIT](LICENSE)

<div align="center"><sub><a href="#top">Back to top</a></sub></div>

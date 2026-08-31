<a id="top"></a>
<div align="center">

<a href="#-visual-worlds">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/banner-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/media/banner-light.svg" />
    <img alt="SYNAPSE — Cognitive Maximalism Audio Engine" src="docs/media/banner-dark.svg" width="100%" />
  </picture>
</a>

<br />

<p>
  <strong>An album-first native Windows music player &amp; real-time WebGL2 generative art stage.</strong><br />
  Built with <strong>Tauri v2 (Rust)</strong>, <strong>React 19</strong>, and a <strong>60–144 FPS GLSL ES 3.00</strong> optical print shader engine —<br />
  synthesizing <em>Nous Research</em> print artifacts, <em>The Designers Republic</em> grids, and <em>Risograph</em> overprinting.
</p>

<p>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011-141226?style=flat-square&logo=windows11&logoColor=F2B84B" alt="Windows 10/11" />
  <img src="https://img.shields.io/badge/Tauri-v2.13-141226?style=flat-square&logo=tauri&logoColor=415FD6" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/Rust-Audio%20%26%20DSP-141226?style=flat-square&logo=rust&logoColor=E85838" alt="Rust" />
  <img src="https://img.shields.io/badge/React%2019-TypeScript-141226?style=flat-square&logo=react&logoColor=00E5FF" alt="React 19 & TypeScript" />
  <img src="https://img.shields.io/badge/WebGL2-GLSL%20ES%203.00-141226?style=flat-square&logo=webgl&logoColor=CCFF00" alt="WebGL2 GLSL ES 3.00" />
  <img src="https://img.shields.io/badge/DSP-60Hz%20Dual--STFT-141226?style=flat-square&logoColor=F4F1EA" alt="60Hz Dual-STFT DSP" />
</p>

<p>
  <a href="#-visual-worlds"><strong>Visual Worlds</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#-fullscreen-audiovisual-stage"><strong>Shader Stage</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#-providers--integrations"><strong>Providers &amp; OS</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#%EF%B8%8F-architecture"><strong>Architecture</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#-quick-start"><strong>Quick Start</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="#%EF%B8%8F-keyboard-shortcuts"><strong>Shortcuts</strong></a>
  &nbsp;&middot;&nbsp;
  <a href="docs/SETUP_AND_CREDENTIALS.md"><strong>Setup Guide</strong></a>
</p>

<br />

<img src="docs/media/hero-nous-os.png" alt="SYNAPSE — Nous Pixel OS Spatial Desktop" width="100%" />

<sub><em><strong>Nous Pixel OS</strong> (default visual world) — spatial multi-window desktop with live Bark-band telemetry, persistent Up Next queue, and album-first Record Shelf.</em></sub>

</div>

<br />

---

## Why SYNAPSE?

Most desktop music players are either bloated web wrappers locked to one streaming silo or utilitarian file lists stripped of visual soul. **SYNAPSE** is a clean-room native binary (**~12–25 MB**, **~50–90 MB RAM**) engineered around three ideas:

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>01 &nbsp; Album-First, Zero-Login Day One</h3>
      <p>
        Open SYNAPSE and start listening immediately — zero API keys required. Instant multilingual catalog search, artist chronology archives (Studio / EPs &amp; Singles / Live), monumental <strong>Gatefold Specimen Plates</strong>, drag-and-drop local FLAC/ALAC import, and SQLite-cached discovery powered by Deezer, MusicBrainz, Cover Art Archive, and iTunes.
      </p>
    </td>
    <td width="50%" valign="top">
      <h3>02 &nbsp; Native Multi-Provider Audio Core</h3>
      <p>
        One unified Rust audio engine (<code>symphonia</code> + <code>cpal</code> WASAPI) handles local lossless files, standalone <strong>Spotify Premium</strong> (embedded <code>librespot 0.8</code> — zero official Spotify app needed), and pure-Rust <strong>NetEase Cloud Music</strong> with scannable SVG QR login, while tapping raw pre-volume PCM straight into the DSP visualizer.
      </p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>03 &nbsp; 60–144 FPS WebGL2 Optical Print Stage</h3>
      <p>
        A dedicated Rust 60Hz dual-STFT DSP thread streams a zero-GC <code>256B std140</code> Uniform Buffer Object into <strong>5 generative GLSL ES 3.00 shader families</strong> — unified through an OKLab optical print post-pass with Bayer/Blue-Noise/Atkinson dithering, dynamic per-album spot-ink palettes, and adaptive instrumental vs. word-sync kinetic lyrics layouts.
      </p>
    </td>
    <td width="50%" valign="top">
      <h3>04 &nbsp; Six Complete Visual Worlds</h3>
      <p>
        Not superficial CSS color swaps. Switching worlds transforms the entire desktop layout, typography, transport deck, and ambient WebGL2 Bayer backdrop — from spatial multi-window <strong>Nous Pixel OS</strong> and <strong>WipEout / tDR Y2K</strong> telemetry rails to tactile <strong>Hardware Deck</strong> consoles and uncoated rag-paper <strong>Acid Risograph</strong> zines.
      </p>
    </td>
  </tr>
</table>

<br />

## 🎨 Visual Worlds

Switch between **6 distinct visual worlds**, **4 live Canvas2D artwork filters** (`Original` · `Bayer 4×4` · `Xerox 1-bit Atkinson` · `Risograph 2-Drum OKLab`), and a **3-tier sensory texture dial** (`Calm` · `Rich` · `Vivid`) at any time.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/hero-nous-os.png" alt="Nous Pixel OS" width="100%" />
      <br />
      <strong>Nous Pixel OS</strong> <code>default</code><br />
      <sub>Spatial multi-window desktop · obsidian indigo, cobalt &amp; ochre · <code>#141226</code> <code>#415FD6</code> <code>#E85838</code> <code>#F2B84B</code></sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/world-art-flood.png" alt="Art-Flood Tapestry" width="100%" />
      <br />
      <strong>Art-Flood Tapestry</strong><br />
      <sub>Full-bleed editorial canvas · deep cobalt &amp; vermilion tapestry · <code>#0C0B16</code> <code>#293E7A</code> <code>#D64C34</code> <code>#E8A23C</code></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/world-tdr-y2k.png" alt="WipEout / tDR Y2K" width="100%" />
      <br />
      <strong>WipEout / tDR Y2K</strong><br />
      <sub>56px telemetry nav rail · acid lime &amp; cyan anti-gravity HUD · <code>#08090E</code> <code>#00E5FF</code> <code>#CCFF00</code> <code>#FF3344</code></sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/world-te-deck.png" alt="Hardware Deck" width="100%" />
      <br />
      <strong>Hardware Deck</strong><br />
      <sub>Tactile industrial audio console · rotary dB dial &amp; vermilion keys · <code>#191B1F</code> <code>#E6E3DA</code> <code>#FF4F17</code> <code>#00C4A7</code></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/world-acid-riso.png" alt="Acid Risograph" width="100%" />
      <br />
      <strong>Acid Risograph</strong><br />
      <sub>Uncoated rag paper · soy black, fluorescent pink &amp; sunflower overprint · <code>#F0E9D8</code> <code>#111014</code> <code>#FF2A85</code> <code>#F5E628</code></sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/world-prismatic.png" alt="Prismatic Dither" width="100%" />
      <br />
      <strong>Prismatic Dither</strong><br />
      <sub>Ultraviolet polychrome Bayer mesh · magenta-cyan chroma accents · <code>#0E081C</code> <code>#FF2E88</code> <code>#00F0FF</code> <code>#FFD60A</code></sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>Preview: Gatefold Album Specimen Plate</strong> — multi-disc track ledger, format telemetry, and one-click queue controls</summary>
<br />
<a id="top"></a>
<div align="center">
  <img src="docs/media/album-gatefold.png" alt="SYNAPSE Album Gatefold View" width="94%" />
</div>
</details>

<br />

## ⚡ Fullscreen Audiovisual Stage

Press <kbd>F</kbd> anywhere to launch the uninterrupted WebGL2 audiovisual stage. SYNAPSE automatically adapts its composition: **full-bleed gallery mode** for instrumental tracks (zero empty-lyrics boxes), or an **asymmetric editorial kinetic lyrics stage** with word-by-word sweep, synced translations (<kbd>T</kbd>), and offline CJK romanization.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/stage-morphogenesis.png" alt="Instrumental Gallery Mode — Morphogenesis" width="100%" />
      <br />
      <strong>Instrumental Gallery Mode</strong><br />
      <sub><code>01 Morphogenesis</code> · Infrared Signal · 8×8 Bayer dither · live FPS &amp; BPM readout</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img src="docs/media/stage-lyrics.png" alt="Word-Sync Kinetic Lyrics Stage — Hyperbolic Lattice" width="100%" />
      <br />
      <strong>Kinetic Word-Sync Lyrics Stage</strong><br />
      <sub><code>04 Hyperbolic Lattice</code> · syllable-level sweep, NetEase YRC + LRCLIB waterfall &amp; sync offset</sub>
    </td>
  </tr>
</table>

<a id="top"></a>
<div align="center">
  <img src="docs/media/stage-shader-lab.png" alt="Live Shader Lab Console" width="100%" />
  <br />
  <sub><em><strong>Shader Lab (<kbd>C</kbd>)</strong> — real-time control over shader family, 7 OKLab 5-stop palettes, dither kernel, pixel scale (<code>1×–6×</code>), motion/density, chromatic offset, and audio capture routing.</em></sub>
</div>

<br />

### Five Real-Time GLSL ES 3.00 Generative Families

| Key | Family | GPU Algorithm | Audio-Reactive Coupling |
| :-: | :--- | :--- | :--- |
| <kbd>1</kbd> | **Morphogenesis** | Anisotropic Gray-Scott Reaction-Diffusion PDE | Bass &amp; SuperFlux kick feed/kill modulation, harmonic chemical advection |
| <kbd>2</kbd> | **Topography** | Domain-warped fBM + Curl Flow + `fwidth` Iso-Contours | Multi-timescale section energy altitude, mid-band ridge warping |
| <kbd>3</kbd> | **Synaptic Fluid** | Stable Fluids Navier-Stokes + Chromatic Plate Split | Percussive onset velocity injection, HPSS harmonic ink diffusion |
| <kbd>4</kbd> | **Hyperbolic Lattice** | KIFS Folded 3D SDF Raymarcher + Sobel Phosphor Plotter | Comb-filter BPM/PLL camera lock, high-band crystalline fold angles |
| <kbd>5</kbd> | **Cellular Strata** | Voronoi Ridge Attractors + Feedback Stipple Swarm | 6-band Bark spectral dispersion, snare/hat stipple bursts |

> **Unified Optical Print Post-Pass:** Every family pipes through a shared print-making post-stage featuring variable coarse pixelation (`1×–6×`), selectable `8×8` Bayer / `64×64` Blue-Noise / Atkinson / Smooth dithering, **OKLab 5-stop palette quantization** (*Album Spot-Ink Auto*, *Nous Parchment*, *Acid Riso*, *Phosphor CRT*, *Cobalt Xerox*, *Infrared Signal*, *Monochrome Woodcut*), transient chromatic misregistration, xerographic paper grain, and `700ms` Bayer dither-dissolve family crossfades.

<br />

## 🔌 Providers & Integrations

| Module | Implementation | Highlights |
| :--- | :--- | :--- |
| **Local Library** | `symphonia` · `cpal` WASAPI · `lofty` · `walkdir` | Lossless/Hi-Res FLAC, ALAC, WAV, AIFF, MP3, OGG, M4A/AAC · drag-and-drop folders/files · embedded art cached via CORS-safe `synapse://art/` |
| **Spotify Premium** | Embedded `librespot 0.8` (`spotify-native`) | Standalone OAuth 2.0 PKCE (`127.0.0.1:8898`) + Zeroconf Spotify Connect · 320 kbps Ogg Vorbis with direct PCM visualizer tap · no Spotify app required |
| **NetEase Cloud Music** | Pure-Rust `weapi` / `eapi` encrypted client | Scannable in-app SVG QR login (`MUSIC_U` in Windows Credential Manager) · track streaming + word-by-word `yrc` / `tlyric` / `romalrc` lyrics |
| **Zero-Key Discovery** | Deezer Public API · MusicBrainz · Cover Art Archive · iTunes | Works out of the box with zero login · strict 1 req/s MusicBrainz token bucket · SQLite-cached artist chronologies, charts, 1000px art &amp; 30s previews |
| **Lyrics Waterfall** | Local `.lrc`/`.ttml` → NetEase YRC → LRCLIB | Automatic syllable-synced &amp; line-synced fallback · synced translations · offline Japanese (`wana_kana`), Chinese (`pinyin`), and Korean romanization |
| **Windows SMTC** | `windows 0.62` WinRT interop | Native Windows 10/11 lockscreen &amp; taskbar overlay, in-memory artwork stream, timeline scrubber sync, hardware media keys |
| **Discord Rich Presence** | Native named-pipe IPC (`\\.\pipe\discord-ipc-*`) | `ActivityType::Listening` with live start/end timestamps, album tooltip, and automatic HTTPS cover resolution for local FLAC files |
| **Last.fm Scrobbling** | Desktop OAuth · `keyring` · SQLite outbox | Enforces official `>30s` and `≥min(50%, 240s)` active-play rules across pauses, seeks &amp; repeats · batches up to 50 offline scrobbles automatically |
| **WASAPI Loopback** | `wasapi` process &amp; system loopback | Drive the 5 WebGL2 shaders from Direct PCM tap (pre-volume, zero Windows chimes), isolated app audio, or **any audio playing on your PC** |

> See **[docs/SETUP_AND_CREDENTIALS.md](docs/SETUP_AND_CREDENTIALS.md)** for step-by-step setup of Spotify Premium, NetEase QR login, Last.fm API keys, Discord Rich Presence, and local folders.

<br />

## 🏛️ Architecture

```mermaid
flowchart LR
  subgraph SOURCES["Audio Sources"]
    LOCAL["Local Library\n(symphonia + lofty)"]
    SPOT["Spotify Premium\n(librespot 0.8)"]
    NET["NetEase & Previews\n(HTTP / weapi)"]
    LOOP["WASAPI Loopback\n(Process / System)"]
  end

  subgraph RUST["Native Rust Backend (Tauri v2)"]
    MIX["Unified Audio Engine\nCPAL WASAPI Out"]
    RING["Lock-Free SPSC\n(rtrb PCM Ring)"]
    DSP["60Hz Dual-STFT DSP\n(4096 BH + 1024 Hann\nrealfft · SuperFlux · HPSS)"]
    DB["SQLite WAL\n+ Art Protocol\n(synapse://art/)"]
    OS["OS & Social\nSMTC · Discord IPC\nLast.fm Outbox"]
  end

  subgraph FRONTEND["WebView2 Frontend (React 19 + TypeScript)"]
    UBO["256B std140 UBO\n(Zero-GC Binary IPC)"]
    GL["WebGL2 / GLSL ES 3.00\n5 Generative Families\n+ OKLab Print Post-Pass"]
    UI["Adaptive UI Shell\n6 Visual Worlds\n(Zustand Stores)"]
  end

  LOCAL & SPOT & NET --> MIX
  MIX -->|"Pre-volume f32 PCM"| RING
  LOOP --> RING
  RING --> DSP
  DSP -->|"Channel Raw Bytes"| UBO
  UBO --> GL
  DB <--> UI
  MIX <--> OS
```

<details>
<summary><strong>Tech Stack &amp; Repository Layout</strong></summary>

<br />

| Layer | Technologies |
| :--- | :--- |
| **Desktop Shell** | Tauri v2 (`2.13`), Edge WebView2 (ANGLE D3D11 WebGL2), frameless custom titlebar |
| **Audio &amp; DSP** | `symphonia`, `cpal`, `wasapi`, `rtrb`, `realfft`, `lofty`, `librespot 0.8` |
| **Data &amp; Security** | `rusqlite` (bundled SQLite WAL), `keyring` (Windows Credential Manager), custom `synapse://` URI protocol |
| **Frontend** | React 19, TypeScript 5.7, Vite 6, Zustand 5, Canvas2D artwork filter pipeline |
| **GPU / Shaders** | Custom WebGL2 multi-pass FBO engine (`src/visualizer/Engine.ts`) + 6 GLSL ES 3.00 shader modules |
| **Verification** | Headless Microsoft Edge Playwright visual &amp; WebGL2 audit suite (`tests/visual/audit-ui.mjs`) |

```text
synapse/
├── src/
│   ├── components/
│   │   ├── chrome/         # TitleBar, SpatialSidebar, NavRail, TransportChassis, CommandPalette, QueueDrawer
│   │   ├── fullscreen/     # FullscreenStage, LyricsOverlay, VisualizerControls (Shader Lab)
│   │   ├── views/          # Discover, AlbumDetail, Artist, Search, Library, PlaylistDetail, Settings
│   │   └── visual/         # AmbientCanvas, ArtworkPlate, BarcodeStamp, MiniTelemetry, SynapseIcons
│   ├── services/           # Tauri IPC bridge, binary audioStream, OKLab artPipeline, ditherField
│   ├── stores/             # Zustand stores (player, navigation, theme, visualizer)
│   └── visualizer/         # WebGL2 Engine + 5 shader families + Optical Print post-pass + OKLab palettes
├── src-tauri/src/
│   ├── audio/              # symphonia/cpal decoder, 60Hz realfft DSP engine, WASAPI loopback
│   ├── commands/           # Tauri IPC command & binary channel handlers
│   ├── integrations/       # Windows WinRT SMTC, Discord named-pipe IPC, Last.fm outbox, Lyrics waterfall
│   ├── providers/          # Local scanner, Zero-Key Discovery, librespot Spotify, encrypted NetEase client
│   └── db.rs               # SQLite WAL schema, metadata cache & offline scrobble queue
├── docs/                   # ARCHITECTURE.md, CONTRACTS.md, SETUP_AND_CREDENTIALS.md, media/
└── tests/visual/           # Automated headless Edge UI & WebGL2 audit script
```

For deep dives, see **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** and **[docs/CONTRACTS.md](docs/CONTRACTS.md)**.

</details>

<br />

## 🚀 Quick Start

### Prerequisites

- **OS:** Windows 10 (Build 19041 / 2004+) or Windows 11 with Evergreen WebView2 Runtime
- **Rust:** `stable-x86_64-pc-windows-msvc` + Visual Studio 2022 Build Tools (C++ workload)
- **Node.js:** v22+

### Run in Development

```powershell
git clone https://github.com/deusalter/synapse.git
cd synapse
npm.cmd install
cargo tauri dev
```

### Build Standalone Executable &amp; Windows NSIS Installer

```powershell
cargo tauri build --bundles nsis
```

Build artifacts are generated at:
- **Standalone binary:** `src-tauri/target/release/synapse.exe`
- **Windows installer:** `src-tauri/target/release/bundle/nsis/SYNAPSE_0.1.0_x64-setup.exe`

### Run Automated Visual &amp; WebGL2 Audit

```powershell
npm.cmd run build
npm.cmd run test:visual
```

<br />

## ⌨️ Keyboard Shortcuts

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Global Navigation &amp; Playback</strong>
      <br /><br />
      <table>
        <tr><td><kbd>Space</kbd></td><td>Play / Pause</td></tr>
        <tr><td><kbd>Ctrl</kbd>+<kbd>K</kbd></td><td>Open Command Palette</td></tr>
        <tr><td><kbd>/</kbd></td><td>Focus Catalog Search</td></tr>
        <tr><td><kbd>F</kbd></td><td>Toggle Fullscreen Stage</td></tr>
        <tr><td><kbd>F11</kbd></td><td>Toggle OS Borderless Fullscreen</td></tr>
        <tr><td><kbd>Q</kbd></td><td>Toggle Queue Drawer</td></tr>
        <tr><td><kbd>M</kbd></td><td>Mute / Unmute</td></tr>
        <tr><td><kbd>Alt</kbd>+<kbd>←</kbd> / <kbd>→</kbd></td><td>History Back / Forward</td></tr>
      </table>
    </td>
    <td width="50%" valign="top">
      <strong>Transport &amp; Fullscreen Stage</strong>
      <br /><br />
      <table>
        <tr><td><kbd>←</kbd> / <kbd>→</kbd></td><td>Seek ±5 seconds</td></tr>
        <tr><td><kbd>Shift</kbd>+<kbd>←</kbd> / <kbd>→</kbd></td><td>Previous / Next Track</td></tr>
        <tr><td><kbd>↑</kbd> / <kbd>↓</kbd></td><td>Volume ±5%</td></tr>
        <tr><td><kbd>1</kbd> – <kbd>5</kbd></td><td>Switch WebGL2 Shader Family <em>(Stage)</em></td></tr>
        <tr><td><kbd>P</kbd></td><td>Cycle Optical Print Palette <em>(Stage)</em></td></tr>
        <tr><td><kbd>C</kbd> / <kbd>L</kbd> / <kbd>H</kbd></td><td>Toggle Shader Lab / Lyrics / HUD <em>(Stage)</em></td></tr>
        <tr><td><kbd>T</kbd></td><td>Toggle Synced Translations <em>(Stage)</em></td></tr>
        <tr><td><kbd>Esc</kbd></td><td>Dismiss Overlay / Exit Stage</td></tr>
      </table>
    </td>
  </tr>
</table>

<br />

---

<a id="top"></a>
<div align="center">

**SYNAPSE** — *Cognitive Maximalism Audio Engine*

<sub>Built with Rust, Tauri v2, React 19 &amp; WebGL2 · <a href="#top">Back to top ↑</a></sub>

</div>

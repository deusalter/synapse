# SYNAPSE — Windows Packaging, Testing & Toolchain Verification Report

> **Recommendation:** **Tauri v2 (`2.13.0`)** with Rust MSVC backend + WebView2 (`158.0.4370.61`) frontend + `playwright-core` (`1.65.2`) driving the locally installed Microsoft Edge (`158.0.4370.61`) for visual/WebGL2 verification.
>
> **Verification Status:** All critical toolchain, native MSVC compile/link, hardware WebGL2, headless screenshot, and installer bundler prerequisites have been live-tested and verified on this machine (`Windows 11 10.0.26200`, `NVIDIA RTX 6000 Ada Generation`).

---

## 1. Local Machine & Toolchain Verification

### 1.1 Verified Environment Inventory

| Component | Status | Exact Version / Path |
|---|---|---|
| **OS** | Verified | Microsoft Windows 11 Home `10.0.26200` (64-bit) |
| **GPUs** | Verified | `NVIDIA RTX 6000 Ada Generation` (Driver `32.0.15.9672`) + `AMD Radeon(TM) Graphics` |
| **Rust / Cargo** | Verified | `rustc 1.100.1 (20ddd0171 2026-11-25)`, `cargo 1.100.1`, target `stable-x86_64-pc-windows-msvc` |
| **Tauri CLI (Rust)** | Pre-installed | `tauri-cli 2.13.0` (`C:\Users\abhin\.cargo\bin\cargo-tauri.exe`) |
| **VS Build Tools 2022** | Verified | `17.14.37906.3` (`C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools`) |
| **MSVC Toolchain** | Verified | `14.44.35207` — `cl.exe`, `link.exe`, `lib.exe`, `nmake.exe` present in `VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64` |
| **Windows 10/11 SDK** | Verified | `10.0.26100.0` — `rc.exe`, `mt.exe`, `signtool.exe` present in `Windows Kits\10\bin\10.0.26100.0\x64` |
| **NSIS Bundler Cache** | Pre-cached | `NSIS-3.13` (`makensis.exe`) + `nsis_tauri_utils-0.6.1` in `%LOCALAPPDATA%\tauri\` |
| **WiX Toolset** | Not cached | Not locally cached; Tauri v2 auto-downloads WiX v3 only if `--bundles msi` is requested |
| **CMake / Ninja** | Bundled (not on `PATH`) | Present under VS Build Tools `Common7\IDE\CommonExtensions\Microsoft\CMake\{CMake\bin,Ninja}` |
| **NASM / Perl** | Not installed | Not present on `PATH` (important for Rust TLS crate selection; see Section 4.2) |
| **Node.js / npm** | Verified | `node v22.23.2`, `npm 12.0.2`, `npx 12.0.2` (`C:\Users\abhin\AppData\Local\hermes\node\`) |
| **Microsoft Edge** | Verified | `158.0.4370.61` (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`) |
| **Edge WebView2 Runtime** | Verified | `158.0.4370.61` (`C:\Program Files (x86)\Microsoft\EdgeWebView\Application\158.0.4370.61`) |
| **Cargo Registry Cache** | Pre-warmed | `1,032` crates cached including `tauri-2.13.0`, `tauri-build-2.8.0`, `tauri-bundler-2.11.0`, `tauri-runtime-wry-2.13.0`, `webview2-com-0.39.1`, `rusqlite-0.37.0`, `windows-0.62.2`, and Tauri v2 core plugins (`dialog`, `fs`, `opener`, `single-instance`, `autostart`) |

### 1.2 Live Build & Link Verification Results (Temp Sandbox, Zero Repo Pollution)

1. **Rust + MSVC Linker Test (`$env:TEMP\rust_check`, cleaned up after test):**
   - Command: `cargo build --release` (run directly from default PowerShell without sourcing `vcvars64.bat`).
   - Result: **`EXIT_CODE=0`**, compiled & linked in **`0.37s`** (`409 ms` wall), binary executed and printed `RUST_MSVC_LINK_OK`.
   - Conclusion: `rustc` auto-discovers VS 2022 Build Tools `link.exe` and Windows SDK `10.0.26100.0` cleanly with zero environment setup.

2. **MSVC C Compiler + Windows SDK Header Test (`$env:TEMP\c_check`, cleaned up after test):**
   - Compiled `#include <windows.h>` with `cl.exe` via `vcvars64.bat`.
   - Result: **`CL_EXIT=0`**, binary executed and printed `MSVC_C_SDK_OK`.
   - Conclusion: Pure-C crates using `cc-rs` (such as `rusqlite` with `features = ["bundled"]`) will compile natively with MSVC `cl.exe` (which `cc-rs` auto-discovers via VS registry/vswhere).

3. **Critical PowerShell ExecutionPolicy Finding:**
   - PowerShell 5.1 ExecutionPolicy is `Undefined` across all scopes (defaults to `Restricted`).
   - Running bare `npm` or `npx` in PowerShell invokes `npm.ps1` and fails with `PSSecurityException` (`UnauthorizedAccess`).
   - **Verified Fix:** Always invoke **`npm.cmd`** and **`npx.cmd`** from PowerShell scripts/automation (or run inside `cmd.exe /c`). Tauri's `beforeDevCommand` / `beforeBuildCommand` run via `cmd /C` on Windows, so `"npm run dev"` inside `tauri.conf.json` resolves `npm.cmd` automatically.

---

## 2. Node, Headless Edge & Playwright Visual Testing Verification

Because Microsoft Edge (`158.0.4370.61`) and Edge WebView2 Runtime (`158.0.4370.61`) share the **exact same Chromium 158 engine and ANGLE D3D11 GPU backend**, we can run fast automated UI and WebGL2 visual regression tests without downloading a ~150+ MB Playwright Chromium binary.

### 2.1 Live Verification Results

| Test | Method | Result |
|---|---|---|
| **Headless Edge CLI DOM + WebGL2** | `Start-Process msedge.exe --headless=new --user-data-dir=... --dump-dom` | **`DOM_EXIT=0`**, `webgl2: true`, Renderer: `ANGLE (NVIDIA, NVIDIA RTX 6000 Ada Generation (0x000026B1) Direct3D11 vs_5_0 ps_5_0, D3D11)` |
| **Headless Edge CLI Screenshot** | `Start-Process msedge.exe --headless=new --user-data-dir=... --screenshot=...` | **`SHOT_EXIT=0`**, PNG created (`15,999 bytes`) |
| **`playwright-core@1.65.2` + Local Edge** | `chromium.launch({ executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true, args: ['--use-gl=angle', '--use-angle=d3d11'] })` | **`PW_EXIT=0`**, installed `1` package (no browser download!), WebGL2 `gl.clear` + `gl.readPixels` returned exact RGBA `[51, 178, 255, 255]` on **NVIDIA RTX 6000 Ada D3D11**, captured `1280x720` PNG (`9,177 bytes`) in **`772 ms`** |

> **PowerShell CLI Note:** Invoking `msedge.exe` directly in PowerShell returns immediately because it is a Windows GUI-subsystem binary. Always use `playwright-core` (recommended) or `Start-Process -Wait` with an isolated `--user-data-dir`.

### 2.2 Recommended Two-Tier Automated Visual & Integration Test Strategy

1. **Tier 1 — Fast UI & WebGL2 Shader Visual Tests (`playwright-core` + `msedge.exe`):**
   - Dev dependency: `"playwright-core": "^1.65.2"` (1 package, zero browser binaries downloaded).
   - Start Vite dev server (or `vite preview`), launch local `msedge.exe` via `executablePath`, inject a deterministic mock Tauri IPC bridge (or mock FFT/track state), verify zero console errors, verify WebGL2 canvas draws non-blank frames, and capture screenshots at desktop/mini-player viewports.
   - Runs in **< 1 second per test** with real hardware-accelerated ANGLE D3D11 WebGL2 rendering.

2. **Tier 2 — Full Tauri Desktop Integration via WebView2 CDP:**
   - Launch the real Tauri debug app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"` (or `additionalBrowserArgs` in dev config) as a **standard non-elevated user process**.
   - Attach `playwright-core` via `chromium.connectOverCDP('http://127.0.0.1:9222')` to drive real Rust IPC commands (`librespot`, WASAPI, `rusqlite`, SMTC) and capture live app screenshots.
   - **WebView2 150+ Caveat:** Recent WebView2 runtimes ignore `WEBVIEW2_*` environment variables when the host process runs elevated (Administrator). Keep dev/test runs non-elevated, or pass `--remote-debugging-port` through WebView2's `additionalBrowserArgs` builder API in debug builds.

---

## 3. Architectural Comparison: Tauri v2 vs Electron for SYNAPSE

| Dimension | **Tauri v2 (`2.13.0`)** *(Recommended)* | **Electron (`45.7.0`)** |
|---|---|---|
| **Native Rust Backend (`librespot`, WASAPI loopback, `rustfft`, `rusqlite`, `souvlaki` SMTC, `discord-rich-presence`, `symphonia`)** | **Native first-class.** Entire backend compiles into a single Rust binary. Direct zero-glue calls to `windows` crate (WASAPI/SMTC), `librespot`, `symphonia`, `rustfft`, and `rusqlite`. No ABI/N-API/node-gyp boundary. | **High friction.** Requires either maintaining a `napi-rs` Rust native addon (rebuilt per Electron Node ABI) or spawning a sidecar Rust daemon over stdio/WebSocket + managing process lifecycle/orphans. |
| **WebGL2 & GPU Acceleration on Windows** | **Full parity.** Edge WebView2 (`158.0.4370.61`) uses Chromium 158 + ANGLE D3D11 directly on the RTX 6000 Ada GPU. Zero extra flags required. | **Full parity.** Bundled Chromium (`45.7.0`) + ANGLE D3D11. Slightly more control over fixed Chromium flags, at the cost of shipping a second Chromium. |
| **Binary & Installer Size** | **~8–15 MB** NSIS installer / **~12–25 MB** standalone `.exe` (uses OS WebView2 runtime already present on Windows 11). | **~110–180 MB** installer / **~280–350 MB** unpacked on disk (bundles full Chromium + Node.js). |
| **Idle & Active RAM Usage** | **~45–95 MB** total (thin Rust host + shared OS WebView2 processes). Critical for a background music player & always-on visualizer. | **~180–350 MB** baseline (dedicated Chromium main + renderer + GPU + Node process). |
| **Cold Startup Time** | **~300–600 ms** (compiled native Rust binary + OS-cached WebView2). | **~1.5–3.0 s** (unpack/init V8 + Node + Electron Chromium runtime). |
| **Audio Visualizer IPC (60–120 FPS FFT)** | **Excellent with Tauri v2 `Channel` + raw binary `InvokeResponseBody::Raw(Vec<u8>)`** (zero JSON serialization overhead for `Float32Array` FFT bins). | Fast via `ipcRenderer` structured clone / `MessagePort` `ArrayBuffer` transfer, but requires crossing Rust -> N-API/sidecar -> Main -> Renderer (extra hop). |
| **Windows Packaging** | `cargo tauri build --bundles nsis` (NSIS 3.13 **already cached locally**) or `--no-bundle` for standalone `.exe`. Optional MSI via WiX. | Requires `electron-builder` or Electron Forge + downloading ~100 MB Electron prebuilts + code-signing/NSIS setup. |
| **Local Toolchain Readiness** | **100% Ready Today:** `rustc 1.100.1`, `cargo-tauri 2.13.0`, MSVC `14.44`, SDK `10.0.26100`, WebView2 `158`, NSIS `3.13`, and 1,032 crates already cached. | Needs fresh `electron` (~100 MB download), `electron-builder`, and `napi-rs` toolchain setup. |

### Verdict

**Choose Tauri v2 (`2.13.0`).** SYNAPSE's core differentiators — native `librespot` playback, low-latency WASAPI loopback capture, real-time `rustfft` analysis, `symphonia` local audio decoding, `rusqlite` library indexing, Windows SMTC (`souvlaki`), and Discord Rich Presence — are **all Rust-native**. Tauri v2 eliminates the N-API / sidecar complexity tax completely, cuts memory and installer footprint by ~80–90%, delivers identical D3D11 hardware WebGL2 shader performance via WebView2 158, and is already pre-provisioned on this machine.

---

## 4. Critical Windows & Tauri v2 Gotchas (Avoid Dead Ends)

1. **PowerShell `npm.cmd` / `npx.cmd` Rule:**
   - Never run bare `npm` or `npx` in Windows PowerShell 5.1 on this machine (`ExecutionPolicy` blocks `npm.ps1`). Use `npm.cmd` / `npx.cmd` in scripts, or use `cargo tauri dev` / `cargo tauri build` directly (binary executable at `C:\Users\abhin\.cargo\bin\cargo-tauri.exe`).
2. **Rust Native Build Dependencies (No `nasm` / `perl` on `PATH`):**
   - **Avoid** `openssl` with `vendored` (needs Perl) and `aws-lc-rs` (needs CMake + NASM).
   - **Prefer** `rustls` with `ring` (or `native-tls` using Windows SChannel) for HTTP/TLS crates (`reqwest`, `librespot`), and `rusqlite` with `features = ["bundled"]` (pure C compiled directly via MSVC `cl.exe`, zero CMake/Perl/NASM required).
   - If any crate ever requires CMake/Ninja, prepend `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin` to `PATH`.
3. **WebView2 Custom Protocol, CORS & WebGL2 Tainted Canvas (Album Art):**
   - On Windows, Tauri v2 serves the app on `http://tauri.localhost` (or `https://tauri.localhost` if `useHttpsScheme: true` is set) and local files via `http://asset.localhost` (or `https://asset.localhost`) via `convertFileSrc()`.
   - **Important for WebGL2 Album Art Shaders / Color Extraction:** Drawing remote images (e.g., `https://i.scdn.co/...`) onto a `<canvas>` or uploading them to `gl.texImage2D()` will throw a CORS taint error unless either:
     1. The remote host sends `Access-Control-Allow-Origin: *` AND `<img crossOrigin="anonymous">` is used, **OR** (most reliable & zero-CORS-failure):
     2. Proxy/cache album art through a custom Rust URI protocol (e.g., `synapse://art/<hash>` via `tauri::Builder::register_uri_scheme_protocol`) returning bytes with `Access-Control-Allow-Origin: *` and local disk cache in `$APPDATA/art-cache`. This also works offline for local FLAC/MP3 embedded cover art!
4. **Content Security Policy (CSP) for WebGL2, Shaders, Album Art & Audio:**
   - Tauri v2 enforces CSP in production builds. Explicitly allow `img-src` (`'self' asset: http://asset.localhost https://asset.localhost https://i.scdn.co https://*.scdn.co blob: data:`), `media-src` (`'self' asset: http://asset.localhost https://asset.localhost blob: data:`), `connect-src` (`'self' ipc: http://ipc.localhost https://api.spotify.com https://accounts.spotify.com`), and `worker-src 'self' blob:` (if using Web Workers / OffscreenCanvas).
   - Note: WebGL2 GLSL shaders are compiled from strings via `gl.shaderSource` / `gl.compileShader` — they do **not** require `unsafe-eval`.
5. **High-Frequency 60–120 FPS Audio Visualizer IPC:**
   - Do **not** push large JSON arrays over `app.emit()` at 60–120 Hz.
   - Use Tauri v2 **`tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>`** sending `InvokeResponseBody::Raw(bytes)` (packed little-endian `f32` spectrum + waveform + beat/RMS header, ~1–4 KB per frame) received directly as `ArrayBuffer` / `Float32Array` on the frontend with zero JSON parse/GC pressure.
6. **Tauri v2 Capabilities System (`src-tauri/capabilities/default.json`):**
   - Windows have **zero** IPC/plugin permissions by default in Tauri v2 until mapped in `src-tauri/capabilities/default.json`.
   - For a custom frameless titlebar (`decorations: false`), explicitly include `core:window:allow-minimize`, `core:window:allow-toggle-maximize`, `core:window:allow-close`, `core:window:allow-start-dragging`, and `core:window:allow-set-always-on-top` (for mini-player mode).
7. **Windows Packaging Defaults:**
   - Set `bundle.targets` to `["nsis"]` so `cargo tauri build` uses the pre-cached `NSIS-3.13` immediately (zero WiX download wait).
   - Use `cargo tauri build --no-bundle` during rapid release verification to produce the standalone executable directly at `src-tauri/target/release/synapse.exe`.
   - Set `bundle.windows.webviewInstallMode: { "type": "downloadBootstrapper" }` (lightest installer; Windows 11 ships Evergreen WebView2 out of the box, and Windows 10 falls back cleanly to the bootstrapper).

---

## 5. Recommended Stack & Starter Configuration

### 5.1 Package & Tooling Versions

- **Backend:** `tauri = "2.13"`, `tauri-build = "2.8"`, `rusqlite = { version = "0.37", features = ["bundled"] }`, `windows = "0.62"`, `rustfft`, `symphonia`, `souvlaki`, `discord-rich-presence`, `librespot` (configured with `rustls` / `ring` or `native-tls`, never vendored OpenSSL).
- **Frontend:** Vite + React + TypeScript + WebGL2 (custom GLSL shaders / Three.js or raw WebGL2) + `@tauri-apps/api@^2.13.0`.
- **CLI & Test Runner:** `cargo tauri` (`2.13.0` already on `PATH`) + `@tauri-apps/cli@^2.13.0` (devDependency) + `playwright-core@^1.65.2` (devDependency, targeting local `msedge.exe`).

### 5.2 Recommended `src-tauri/tauri.conf.json` Core Sections

```json
{
  "$schema": "https://schema.tauri.app/config/2",
  "productName": "SYNAPSE",
  "version": "0.1.0",
  "identifier": "app.synapse.desktop",
  "build": {
    "beforeDevCommand": "npm run dev",
    "devUrl": "http://localhost:1420",
    "beforeBuildCommand": "npm run build",
    "frontendDist": "../dist"
  },
  "app": {
    "windows": [
      {
        "label": "main",
        "title": "SYNAPSE",
        "width": 1360,
        "height": 860,
        "minWidth": 960,
        "minHeight": 640,
        "decorations": false,
        "transparent": false,
        "backgroundColor": "#08090f",
        "resizable": true
      }
    ],
    "security": {
      "assetProtocol": {
        "enable": true,
        "scope": ["$APPDATA/**", "$AUDIO/**", "$MUSIC/**"]
      },
      "csp": "default-src 'self' ipc: http://ipc.localhost; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost https://asset.localhost https://i.scdn.co https://*.scdn.co blob: data:; media-src 'self' asset: http://asset.localhost https://asset.localhost blob: data:; connect-src 'self' ipc: http://ipc.localhost https://api.spotify.com https://accounts.spotify.com; worker-src 'self' blob:"
    }
  },
  "bundle": {
    "active": true,
    "targets": ["nsis"],
    "windows": {
      "webviewInstallMode": {
        "type": "downloadBootstrapper"
      },
      "nsis": {
        "installMode": "currentUser"
      }
    }
  }
}
```

### 5.3 Recommended `src-tauri/capabilities/default.json`

```json
{
  "$schema": "../gen/schemas/desktop-schema.json",
  "identifier": "default",
  "description": "Default SYNAPSE desktop capabilities for Windows",
  "windows": ["main"],
  "platforms": ["windows"],
  "permissions": [
    "core:default",
    "core:window:allow-minimize",
    "core:window:allow-toggle-maximize",
    "core:window:allow-close",
    "core:window:allow-start-dragging",
    "core:window:allow-set-size",
    "core:window:allow-set-always-on-top",
    "dialog:default",
    "opener:default"
  ]
}
```

### 5.4 Recommended `playwright-core` Edge Launch Helper (`tests/visual/launch-edge.mjs`)

```js
import { chromium } from 'playwright-core';

export const EDGE_PATH =
  process.env.SYNAPSE_EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

export async function launchEdge() {
  return chromium.launch({
    executablePath: EDGE_PATH,
    headless: true,
    args: ['--use-gl=angle', '--use-angle=d3d11'],
  });
}
```

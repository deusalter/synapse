# Synapse — Performance Engineering Report

Comprehensive before-and-after benchmark report, architectural summary, regression validation, and reproduction guide for branch `perf/extreme-optimization` (base: `master` @ `604b301`).

> **Environment**: Windows 11 · AMD Ryzen 9 9950X3D (16C/32T) · NVIDIA RTX 6000 Ada · Microsoft Edge (WebView2/Chromium D3D11 WebGL2) · Rust 1.100.1 · Node 22.23.2.  
> **Constraints upheld**: All 6 visual worlds, textures, dithered artwork filters, animations, 5 WebGL2 fullscreen shader families, synchronized lyrics, audio quality, and playback reliability are preserved verbatim. Merged PR #1 (`feat/lyrics-sync-optimization`, `ddf3698`) cleanly into this branch and integrated its `outputLatencyMs`, `clockMonoMs`, and `seekSeq` timing fields into `PlaybackTick`.

---

## 1. Executive Summary — Verified Before vs. After

### Frontend (Production `dist/`, Playwright + Edge + CDP)

| Workload & Metric | Baseline (`master`) | Optimized (`final`) | Improvement |
|---|---:|---:|---:|
| **Total Production Bundle** | 4,473.9 KB (170 files) | **3,419.9 KB** (117 files) | **-1,054.0 KB (-23.6%)** |
| Legacy `.woff` Font Files | 69 files (1,051.9 KB) | **0 files (0 KB)** | **-100%** |
| Entry JS / Entry CSS | 418.6 KB / 141.6 KB | **335.7 KB / 89.6 KB** | **-19.8% / -36.7%** |
| Cold Startup Script P50 | 158.8 ms | **37.3 ms** | **4.26× faster (-76.5%)** |
| Warm Startup TTI P50 | 202.2 ms | **94.9 ms** | **2.13× faster (-53.1%)** |
| **2,000 Saved Albums — Mount** | 2,533.0 ms | **567.9 ms** | **4.46× faster (-77.6%)** |
| **2,000 Saved Albums — DOM Nodes** | 54,220 | **1,730** | **-96.8% (O(1) constant)** |
| **2,000 Saved Albums — JS Heap** | 52.05 MB | **14.11 MB** | **-72.9%** |
| **2,000 Saved Albums — Scroll P50 (4× CPU)** | 3,933.2 ms | **4.2 ms** | **936× faster (-99.9%)** |
| **2,000 Saved Albums — Scroll P95 (4× CPU)** | 4,933.2 ms | **45.8 ms** | **107.7× faster (-99.1%)** |
| **2,000 Saved Albums — Scroll Max Long Task** | 5,123 ms | **0 ms** | **100% eliminated** |
| **Album Filter Typing P95 / Max (4× CPU)** | 804.1 ms / 5,067.2 ms | **59.9 ms / 67.9 ms** | **13.4× / 74.6× faster** |
| **1,000-Track Queue — DOM Nodes** | 52,990 | **2,803** | **-94.7%** |
| **10 Hz Playback Tick P50 / P95 (1k Queue)** | 54.15 ms / 94.95 ms | **4.74 ms / 6.77 ms** | **11.4× / 14.0× faster** |
| **10 Hz Playback Tick JS Script / Tick** | 41.91 ms | **0.74 ms** | **56.6× faster (-98.2%)** |
| **Track Switch Latency P50 / P95 (1k Queue)** | 652.9 ms / 701.8 ms | **39.1 ms / 45.9 ms** | **16.7× / 15.3× faster** |
| **Fullscreen `synaptic_fluid` (DPR=2) JS/s** | 265.5 ms/s | **44.1 ms/s** | **6.0× lower (-83.4%)** |
| **Fullscreen All 5 Shader Families (DPR=2)** | 222–240 FPS (P99 8.5 ms) | **235–239 FPS (P99 4.3 ms)** | **Locked 240 Hz, 0 drops** |
| **Riso 2-Pass Dither (32 cards) Max Spike** | 75.0 ms | **16.8 ms** (0 long tasks) | **4.46× smoother** |
| **Idle Paused (`nous_os`) rAF/s / Script/s** | 260.8 /s · 6.26 ms/s | **6.3 /s · 0.91 ms/s** | **-97.6% rAF · -85.5% JS** |
| **Idle Paused (`tdr_y2k`) rAF/s / Recalc/s** | 504.0 /s · 241.6 /s | **6.0 /s · 14.5 /s** | **-98.8% rAF · -94.0% recalc** |
| **Idle Paused (`art_flood`) rAF/s / Task/s** | 19.2 /s · 9.15 ms/s | **6.3 /s · 3.16 ms/s** | **-67.2% rAF · -65.5% task** |
| **Memory Stability (Prolonged Session)** | 11.20 → 14.24 MB (+3.04 MB) | **6.56 → 8.97 MB (+2.41 MB)** | **-37% peak heap** |

### Rust Backend (`cargo test --release --test perf_bench`)

| Subsystem & Metric | Baseline (`master`) | Optimized (`final`) | Improvement |
|---|---:|---:|---:|
| **100k DB `search_local` Cold P50 / P95** | 6.29 ms / 238.10 ms | **0.60 ms / 3.51 ms** | **10.5× / 67.8× faster** |
| **100k DB `search_local` Warm P50 / P95** | 5.79 ms / 263.63 ms | **0.40 ms / 3.28 ms** | **14.5× / 80.4× faster** |
| **10k DB `search_local` Warm P50 / P95** | 4.61 ms / 14.48 ms | **0.14 ms / 0.46 ms** | **32.9× / 31.5× faster** |
| **100k DB `get_local_albums` P50 / P95** | 94.24 ms / 114.76 ms | **4.56 ms / 5.72 ms** | **20.7× / 20.1× faster** |
| **100k DB `local_counts` P50** | 3.33 ms | **0.02 ms** | **166× faster (-99.4%)** |
| **100k DB `get_local_tracks` P50** | 423.13 ms | **224.10 ms** | **1.89× faster (-47.0%)** |
| **100k DB Concurrent Read-While-Write P50** | 11,061.99 ms | **0.11 ms** | **100,563× faster** |
| **100k DB Concurrent Read-While-Write P95** | 294,671.13 ms (4.9 min) | **41.84 ms** | **7,042× faster** |
| **Local Scan 300 WAV Files (Cold)** | 37.13 ms | **14.30 ms** | **2.60× faster (-61.5%)** |
| **Local Scan 300 WAV Files (Warm Unchanged)** | 32.52 ms | **3.40 ms** | **9.56× faster (-89.5%)** |
| **10 Hz Playback Tick IPC (5k Queue)** | 3,328,197 B (31.7 MB/s, 5.51 ms) | **125 B (0.0012 MB/s, 0.0001 ms)** | **26,625× smaller · 55,100× faster** |
| **Queue `add_next` (500 into 5k) P50** | 16.09 ms | **3.00 ms** | **5.36× faster (-81.4%)** |
| **Queue `add_end` (500 into 5k) P50** | 5.17 ms | **3.36 ms** | **1.54× faster (-35.0%)** |
| **Queue `ShuffleMode::Albums` (10k) P50** | 27.45 ms | **12.17–17.19 ms** | **1.6×–2.3× faster** |
| **Resampler `reset()` (Seek, High 44.1→48k)** | 0.879 ms | **0.000 ms** (<1 µs) | **>8,700× faster** |
| **EQ 10-Band Active `process_10s` (48 kHz)** | 14.31 ms | **6.99 ms** | **2.05× faster (-51.2%)** |

---

## 2. Major Architectural Changes

### 1. Lightweight 10 Hz Playback Tick IPC & State Isolation
- **Backend** (`src-tauri/src/models.rs`, `commands/mod.rs`, `commands/listening.rs`, `integrations/discord_rpc.rs`, `integrations/smtc.rs`): Replaced 10 Hz full-queue `PlaybackSnapshot` cloning/broadcasting with a 173-byte `PlaybackTick` (`synapse://playback-tick`, including PR #1's `outputLatencyMs`, `clockMonoMs`, and `seekSeq` timing fields). Stripped queues before Discord/SMTC/Last.fm fan-out, removed the 800 ms synchronous SMTC startup wait, coalesced bursty SMTC updates, gated 5 s session persistence + activity checkpoints on `is_playing`, and offloaded `checkpoint_pass` to `spawn_blocking`.
- **Frontend** (`src/stores/playerStore.ts`, `src/services/bridge.ts`): Added `onPlaybackTick`/`applyTick`, preserved object reference identity on unchanged tracks/queues (`sameTrack`/`sameTrackList`), coalesced volume slider IPC (45 ms), parallelized `playerStore.init()`, and deduplicated inflight library/status refreshes.

### 2. Constant-DOM Virtualization & Fine-Grained Reactivity
- **Reusable Virtualizer** (`src/components/common/VirtualWindow.tsx`): Zero-dependency `VirtualList` and `VirtualGrid` with quantized visible-range state and `paddingTop`/`paddingBottom` spacers (preserving stacking contexts and drag-and-drop).
- **Views & Chrome**: Virtualized Saved Albums, Liked Tracks, Local Albums, History (`LibraryView.tsx`), `PlaylistDetailView.tsx`, `QueueDrawer.tsx`, and `SpatialSidebar.tsx`. Deferred library filter updates with `useDeferredValue`, isolated `usePositionSeconds()` to leaf badges in `QueueDrawer`, extracted `ToastHost`, lazy-mounted `QueueDrawer`/`CommandPalette`, hid DOM grain/scanlines during fullscreen WebGL2, debounced `TitleBar` resize IPC, bounded caches in `editionModel`/`editionPrefs`/`useEditions`, memoized `aggregateAlbums` (`WeakMap`) and `norm()` in `listeningInsights.ts`, fixed Quick Chip double search in `SearchView.tsx`, and fixed `O(K·Q)` queue insertions in `queueEngine.ts`.

### 3. True Idle Dormancy, WebGL2 Pipeline & Fast Artwork Dithering
- **Idle Dormancy**: `AmbientCanvas`, `MiniPixelSpectrum`, `TeOledSpectrum`, `TdrStereoVu` (direct DOM refs instead of React `setState`), and `SpineAudioFilament` cancel their rAF loops when paused & settled, hidden, compact, fullscreen, or low-perf; `AudioPulse` uses `ResizeObserver` instead of per-frame layout reads.
- **Fullscreen WebGL2** (`src/visualizer/Engine.ts`, `FullscreenStage.tsx`, `Scrubbers.tsx`, `MonetIdentity.tsx`): Module-cached blue-noise texture, lazy shader program compilation (active family + opticalPrint first, remaining prewarmed after 900 ms idle), single unified rAF loop via `setAudioSampler` (eliminating duplicate 240 Hz rAF), transition FBO disposal, and GPU-composited scrubber/playhead transforms (`clipPath`/`scaleX`/`translate3d`).
- **Artwork Pipeline** (`src/services/artPipeline.ts`, `ArtworkPlate.tsx`, `albumBackdrop.ts`): Precomputed 256-entry sRGB LUT + inline scalar OKLab + 4-entry overprint LUT for `applyRiso2Pass`, 2-slot exclusive scratch canvas pool, async `canvas.toBlob` -> `URL.createObjectURL` with ref-counted `revokeObjectURL` eviction, bounded concurrency (`MAX_CONCURRENT_DITHERS = 2`), and skipped backdrop decode when `albumBackdrop === 'off'`.

### 4. Zero-Dead-Font Bundle & Startup Waterfall
- **Build & Fonts** (`vite.config.ts`, `src/main.tsx`, `src/services/fontCatalog.ts`, `src/services/customFonts.ts`): Stripped all 69 legacy `.woff` files (-1,052 KB) while keeping 100% of `.woff2` fonts; lazy-loaded 7 optional catalog fonts on demand; memoized `themeDefaultStack` and eliminated pre-mount `getComputedStyle`.
- **Code Splitting**: Split `CompactModeButtons.tsx` out of `CompactPlayer.tsx`, dynamically code-split 77 KB `previewBackend.ts` out of `bridge.ts` so native Tauri builds never parse preview mocks, and made initial route `LibraryView` eager while lazy-loading `DiscoverView`.

### 5. Rust SQLite WAL Reader Pool, FTS5, Parallel Incremental Scanner & Audio DSP
- **SQLite** (`src-tauri/src/db.rs`): 4-connection read-only WAL reader pool (`read_conn()`) with 16 MB per-reader / 64 MB writer cache & 256 MB mmap, external-content FTS5 (`local_tracks_fts`) + triggers with CJK/symbol `LIKE` fallback, materialized `local_albums` table, chunked 2,500-row upserts with per-chunk affected album refreshes, lock-free JSON serde, `prepare_cached`, expired cache pruning, and O(1) point lookups (`has_saved_albums`, `get_saved_album`, `get_local_albums_by_artist`).
- **Scanner & Startup** (`src-tauri/src/providers/local.rs`, `lib.rs`, `commands/mod.rs`): Incremental `mtime` diffing + deleted-file pruning, multi-threaded `std::thread::scope` metadata probing, single-stat `WalkDir`, embedded art hash dedup, 60 ms scan-progress throttling, `Arc<[u8]>` zero-copy `ArtMemCache` hits under lock, and 2.5 s deferred startup library rescan.
- **Queue & Similarity** (`src-tauri/src/commands/queue.rs`, `similarity.rs`): `O(N)` `HashMap` album shuffle, `O(Q + K)` splice for `add_next`/`add_end`, and non-blocking off-thread `stat()` scanning in `similarity::start_indexing`.
- **Audio & DSP** (`src-tauri/src/audio/resampler.rs`, `eq.rs`, `settings.rs`, `dsp.rs`, `loudness.rs`): In-place sub-microsecond `Resampler::reset()` + cached `Arc<SincTable>`, atomic precomputed linear track gain + cached `norm_glide` + hoisted EQ branch, true signal-energy silence & zero-subscriber dormancy + `select_nth_unstable_by` O(N) medians in `dsp.rs`, and asynchronous `Job::DiscoverAlbum` + batched album KV writes + bounded `mem_cache` + early drop of superseded streamed buffers in `loudness.rs`.

### 6. Reverted Experiment
- Manual 2× loop unrolling / nested iterator zips in `SincState::process` (`resampler.rs`) regressed 10 s stereo resampling from `17.39 ms` to `18.43–19.99 ms` and were reverted back to the clean indexed loop (`17.35 ms`), keeping the sub-microsecond `reset()` and `Arc<SincTable>` cache.

---

## 3. Regression & Correctness Validation

- **TypeScript & Vite Production Build**: `npm.cmd run build` — **0 errors, 0 chunk warnings**.
- **Frontend Unit Tests**: `npm.cmd run test:unit` — **46/46 passed** (editions, listening insights, queue engine, lyrics helpers, window geometry, and PR #1's 7 `lyricSync` timing/reconciler tests).
- **Lyrics Synchronization Evals**: `node tests/lyrics-sync/eval-frontend.mjs` (Dev MAE 9.7 ms, Holdout MAE 14.3 ms, BackJitter=0) and `cargo test --manifest-path src-tauri/Cargo.toml --test lyrics_sync_eval` — **all passed**.
- **Rust Unit Tests**: `cargo test --manifest-path src-tauri/Cargo.toml --lib` — **155/155 passed** (0 failed, 6 hardware/live-network ignored).
- **Post-Merge Benchmarks**: Re-ran `node tests/perf/bench-frontend.mjs --label=post-merge` and `cargo test --release --test perf_bench` after integrating PR #1 (`ddf3698`) and all 3 rounds of blind code review fixes — all key improvements confirmed (173 B `PlaybackTick` at 200 ns / 0.00165 MB/s, 100k DB search 0.56 ms warm / 1.03 ms cold, 100k concurrent read-while-write 0.13 ms P50, 2k albums 1,765 DOM nodes, 212–237 FPS fullscreen WebGL2 DPR=2, 0 long tasks on Riso dither, 0 idle layouts/sec).
- **Visual Fidelity Audit**: Verified all 6 visual worlds (`nous_os`, `art_flood`, `tdr_y2k`, `te_deck`, `acid_riso`, `prismatic`), Queue Drawer, and all 5 Fullscreen WebGL2 shader families with **0 console errors and 0 page errors**.

---

## 4. Independent Reproduction Instructions

### Frontend Benchmark Suite
```powershell
npm.cmd run build
node tests/perf/bench-frontend.mjs --label=repro
# Output saved to test-artifacts/perf/frontend-repro.json
# Add --quick for a fast 10k-only iteration run
```

### Rust Release Benchmark Suite
```powershell
$env:SYNAPSE_PERF_LABEL="repro"
cargo test --manifest-path src-tauri/Cargo.toml --release --test perf_bench -- --ignored --nocapture
# Output saved to test-artifacts/perf/rust-repro.json
```

### Regression Tests
```powershell
npm.cmd run test:unit
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

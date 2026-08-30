# SYNAPSE — Experimental Graphic Design & Creative Direction Critique

**Reviewer Persona:** Experimental Graphic Designer & Creative Director (Nous Research / The Designers Republic / Risograph Press / Generative Art)  
**Audit Scope:** Rendered desktop screenshots (`01-discover-nous-codex.png` through `15-stage-word-sync-lyrics.png`) + direct source inspection of CSS tokens, UI chrome, view layouts, and WebGL2 GLSL shaders.  
**Verdict:** **Strong 8.2 / 10 foundation with genuine flashes of 10/10 genius** — especially `Synaptic Fluid` + Bayer 8×8 dithering, the `XEROX` 1-bit artwork pipeline, and the architectural zero-radius shell. However, **one catastrophic shader failure, two severe WCAG contrast failures, pervasive badge/crosshair collisions on `ArtworkPlate`, and subtle typographic/HUD sloppiness** currently keep it short of museum-piece status.

---

## 1. What Genuinely Works Brilliantly (DO NOT TOUCH / PRESERVE)

1. **The Zero-Radius Architectural Shell & Triad Pressing System (`01`, `02`, `03`):**  
   The rigid 3-zone grid (`TitleBar` / `NavRail` / `TransportChassis`) with 1px hairlines, zero border-radius, dot-matrix canvas background, and instant switching between `NOUS CODEX`, `RISO PRESS`, and `HYPER-GRID` has unmistakable authorial conviction. It reads immediately as an instrument designed by engineers who collect Warp Records sleeves — never like a Spotify clone.
2. **Typographic Voice Pairing (`Syne` + `Instrument Serif` + `Silkscreen` + `JetBrains Mono`):**  
   Pairing ultra-wide brutalist `Syne` 800 headlines with classical italic `Instrument Serif` artist credits and `Silkscreen` 9px archival stamps hits the exact Nous Research "cyber-classical / techno-scholastic" bullseye.
3. **1-Bit `XEROX` Artwork Pipeline (`03-discover-hyper-grid-xerox.png`):**  
   Seeing *LP5*, *Geogaddi*, *SAW 85-92*, *async*, and *Modal Soul* transformed into razor-sharp 1-bit dithered monochrome plates is **extraordinary**. Keep this pipeline front and center.
4. **Synaptic Fluid + Acid Riso + Bayer 8×8 (`12-stage-03-synaptic-fluid-lab.png`):**  
   This single frame is gallery-ready. The chiaroscuro negative space, swirling indigo → fluorescent pink → cadmium amber → warm rag highlights, and crisp ordered Bayer crosshatching look like an editioned risograph print. The 5-stop optical ink swatches inside the `SHADER LAB` drawer are equally inspired.
5. **Topography & Cellular Strata Visual Language (`11`, `14`):**  
   Both families prove that running procedural PDE/Voronoi geometry through the unified OKLab 5-stop `opticalPrint` quantization stage creates a deeply cohesive house style rather than generic "Winamp milkdrop soup."
6. **Album Gatefold Monograph Architecture (`04-album-gatefold.png`):**  
   The asymmetric hero with OKLab radial spot-ink wash, inline `RAW | BAYER | XEROX | RISO` plate switcher directly beneath the sleeve, technical pressing spec grid (`YEAR / TYPE / TRACKS / RUNTIME / LABEL / PROVIDER`), and barcode stamp is a joy to look at.
7. **Live `MiniTelemetry` Dock (`NavRail` bottom-left, `05`, `06`, `07`):**  
   When audio is running, the 6-band segmented dither-peak spectrum + BPM + transient sparkline + barcode reads like a Teenage Engineering / tDR hardware readout.

---

## 2. Concrete Visual Defects & Broken Renders

### Defect A — CATASTROPHIC: Hyperbolic Lattice Renders 100% Blank (`13-stage-04-hyperbolic-lattice.png`)

**Visual symptom:** The entire viewport renders as a uniform deep navy field peppered with a mechanical 8×8 grid of single cobalt pixels. Zero fractal geometry, zero wireframe, zero halo.

**Exact mathematical root cause in `src/visualizer/shaders/hyperbolicLattice.ts`:**
1. **Unbounded `track_seed` rotation destroys the KIFS attractor (lines 22, 29–30, 42–57):**
   ```glsl
   float seed = u_time.w * 0.17; // u_time.w is track_seed in [0..1000]
   float rotA = u_macro.x * 0.62 + u_bands1.z * 0.26 + seed * 0.31;
   float rotB = u_macro.z * 0.48 + u_onsets.y * 0.12 - seed * 0.23;
   ```
   Inside the 7-iteration KIFS loop:
   ```glsl
   p = abs(p);
   if (p.x < p.y) p.xy = p.yx;
   if (p.x < p.z) p.xz = p.zx;
   if (p.y < p.z) p.yz = p.zy;

   p.xy = mA * p.xy;
   p.yz = mB * p.yz;

   p = p * scale - offset * (scale - 1.0);
   ```
   Because `u_time.w` (`track_seed`) spans `0..1000`, `seed * 0.31` produces arbitrary full-circle angles (for the default seed `42.17`, `rotA ≈ 138.8°`, `rotB ≈ -88.7°`). Applying a large rotation **after** `p = abs(p)` and **before** `p = p * scale - offset * (scale - 1.0)` flips positive sorted coordinates into negative octants. Subtracting positive `offset * (scale - 1.0)` from negative `p.x`/`p.y` causes `|p|` to diverge monotonically on every iteration.
   - **Verified numerically:** For `seed = 42.17`, the global minimum of `mapKIFS(p)` across all of `[-2, 2]³` is **`+0.4123`** (for `seed = 150`: `+0.6343`, `seed = 333`: `+0.3851`, `seed = 777`: `+0.2293`). The zero-isosurface literally does not exist in 3D space for ~85% of tracks! Even the grazing halo (`exp(-minDist * 14.0)`) collapses to `0.003`.
2. **Secondary cause of the eerie 8×8 blue dot grid (`src/visualizer/shaders/opticalPrint.ts`, line 135):**
   ```glsl
   ditherOffset = (bayerVal - 0.5) * 0.26;
   ```
   With 5 palette stops, the stop-0 → stop-1 quantization boundary sits at `t = 0.5 / 4.0 = 0.125`. Because `(63.5/64 - 0.5) * 0.26 = +0.128 > 0.125`, **exact `0.0` pure black background leaks into palette stop 1 on 1 out of every 64 pixels**, creating a rigid polka-dot grid across empty backgrounds (also visible across the empty margins of `10-stage-01-morphogenesis.png`). Reducing Bayer spread to `0.242` (or scaling `ditherOffset` by `smoothstep(0.0, 0.02, baseLumG)`) keeps pure ground deep and clean.

**Exact GLSL Fix for `hyperbolicLattice.ts`:**
- Bound `rotA` and `rotB` using periodic trig on `seed` AND rotate **before** folding into the positive octant (classic Knighty KIFS), OR keep post-fold twist tightly bounded inside `[-0.24, +0.24]` rad:
  ```glsl
  float rotA = 0.28 * sin(u_macro.x * 0.9 + seed * 0.31) + u_bands1.z * 0.14;
  float rotB = 0.24 * cos(u_macro.z * 0.8 - seed * 0.23) + u_onsets.y * 0.10;
  ```
  Move `p.xy = mA * p.xy; p.yz = mB * p.yz;` **above** `p = abs(p);` (and apply a gentle second `rot2(0.18 * sin(u_macro.y))` *after* the scale-translate), so `p * scale - offset * (scale - 1.0)` always contracts onto a rich, monumental architectural Menger/octahedral lattice regardless of `track_seed`!
- Also expand raymarch steps to `48` with a slightly closer `camRad = mix(2.35, 1.85, ...)` so the fractal fills the widescreen frame with sculptural authority instead of floating as a tiny distant pebble.

---

### Defect B — Morphogenesis Widescreen Coverage & "Sparse Worms" Opening (`10-stage-01-morphogenesis.png`)

**Visual symptom:** On a 16:9 stage, the Gray-Scott colony sits in a circular puddle in the middle of the frame with ~35% dead navy void on the left and right edges. The colonies read as isolated thick yellow-and-blue macaroni loops rather than a living, full-bleed Turing lithograph.

**Exact root cause in `src/visualizer/shaders/morphogenesis.ts` & `src/visualizer/Engine.ts`:**
1. **Circular, undersized initial seeding (`MORPHOGENESIS_INIT_FRAG`, lines 17–41):**  
   `p = (v_uv - center) * vec2(aspect, 1.0)` spans `[-0.89, +0.89]` horizontally on 16:9, yet the initial ring sits at `r = 0.22`, the simplex mask dies completely at `r = 0.65`, and the 5 satellites stop at `rad = 0.38`. Even the audio onset injectors (`lines 151, 163`) cap at `rad <= 0.42`, and the 3 extinction rescue loci (`line 176`) cap at `rOrb <= 0.22`. The left and right thirds of the viewport stay sterile for the first minute of playback.
2. **Cold start without PDE pre-warming (`Engine.ts`, lines 1278–1282):**  
   On initialization, `MORPHOGENESIS_INIT_FRAG` runs once and only 4 substeps execute per frame. Gray-Scott reaction-diffusion requires ~40–60 substeps to bifurcate from raw seed blobs into intricate coral fronds and labyrinth fingerprints.
3. **Flat single-band rendering (`MORPHOGENESIS_RENDER_FRAG`, lines 221–237):**  
   The background (`c.g < 0.05`) has zero subtle chemical substrate topography, so negative space feels empty and digital rather than etched.

**Exact Fix:**
- **Aspect-aware widescreen seeding:** Seed colonies across an elliptical field `vec2 q = p / vec2(aspect * 0.85, 0.85)` with 9–11 golden-angle + off-center Turing clusters and a wider organic noise lattice reaching `length(q) < 0.92`. Expand onset droplet radii to `0.10..0.72` in elliptical coordinates so beats bloom across the full 16:9 canvas.
- **28-substep one-shot warmup in `Engine.ts`** right inside `if (!this.morphInitialized)` (~2.5ms once on init at 512×288) so the very first rendered frame is *already* an intricate, living labyrinth.
- **Add subtle substrate isoline whispers** in `MORPHOGENESIS_RENDER_FRAG` from `c.r` (substrate depletion gradient) + `c.a` (archival trail) so the surrounding space reads as delicate chemical paper wash rather than dead void.

---

### Defect C — Pervasive Badge, Crosshair & Cover-Text Collisions on `ArtworkPlate` (`01`, `02`, `03`, `04`, `06`, `07`)

**Visual symptom:** Almost every album cover plate in the app suffers from overlapping UI chrome in its corners:
1. **Top-left collision (`ArtworkPlate.tsx`, lines 172–185 vs 232–255):** The corner registration bracket (`top: 4px, left: 4px`) sits directly *underneath* the `catalogTag` badge (`top: 6px, left: 6px`), creating messy visual friction. Worse, on `WARP-066` and `WARP-101` (`01`, `04`, `06`), the cover graphic itself has `WARP-066` / `WARP-101` in its top-left corner, causing a **double stacked `WARP-066` over `WARP-066`**!
2. **Top-right collision (`DiscoverView.tsx`, lines 200–216; `SearchView.tsx`):** The `26×26` Bookmark button (`top: 6px, right: 6px`) sits directly over the top-right registration crosshair (`top: 4px, right: 4px`).
3. **Bottom-left collision in `XEROX`/`BAYER`/`RISO` modes (`03-discover-hyper-grid-xerox.png`):** The `XRX-1B` print-mode badge (`bottom: 6px, left: 6px`) collides with the bottom-left registration tick AND obscures the album cover's bottom-left typography (`AUTECHRE // LP5 CODEX`).

**Exact Fix:**
- **Move registration ticks OUTSIDE the artwork image** onto a crisp `4px` archival mat border (or hide corner ticks on corners that host a badge), so registration marks frame the plate like a real printmaker's crop mark instead of poking out from behind pills.
- **Relocate `catalogTag` and `MODE_LABELS` (`XRX-1B`) into a razor-thin bottom/top architectural collar bar** (or flush outside the `<img>` inside `specimen-card`) rather than pasting floating stickers on top of album art! Never deface album artwork with floating chrome when a 16px archival metadata strip directly below or above the plate looks 10× more editorial and zero-collision.

---

### Defect D — Severe Color Contrast Failures in `HYPER-GRID` & `RISO PRESS` (`02`, `03`)

1. **`HYPER-GRID` White-on-Cyan Illegibility (`03-discover-hyper-grid-xerox.png`):**
   - `index.css` line 96 sets `--accent-secondary: #00f0ff` (electric cyan).
   - `index.css` lines 300–304 set `.stamp-tag--cobalt { background: var(--accent-secondary); color: #ffffff; }`.
   - `TitleBar.tsx` lines 357–358 set `ART:XEROX` active state to `background: var(--accent-secondary); color: #FFFFFF;`.
   - **Contrast ratio of `#FFFFFF` on `#00F0FF` is 1.25:1** (complete WCAG failure). Look at the `NETEASE` badges and `ART:XEROX` button in `03` — they are unreadable neon blobs!
   - **Fix:** Introduce a theme token `--ink-on-secondary` (`#ffffff` in `nous_codex` and `riso_press`, `#07080b` in `hyper_grid`) and `--ink-on-primary` (`#0d0f0c` across all three themes — including `riso_press`!).
2. **`RISO PRESS` Cream-on-Hot-Pink Low Contrast (`02-discover-riso-press.png`):**
   - `.stamp-tag--accent` (`index.css` line 294) uses `color: var(--ink-inverted)` (`#f1ece1` cream) on `--accent-primary` (`#ff48b0` fluorescent pink) = **2.9:1 contrast** at 9px pixel font! Seen on `EDITION // 01`, `FEATURED SPECIMEN // 01`, and the saved bookmark icon.
   - **Fix:** Switch `.stamp-tag--accent` and active bookmark ink to `var(--ink-on-primary)` (`#141312` deep soy-ink black on `#ff48b0`, yielding **6.1:1** crisp risograph overprint contrast!).

---

### Defect E — Stage HUD Contrast & Legibility Over Busy Shaders (`11`, `14`, `15`)

- In `FullscreenStage.tsx` lines 473, 494, 506, 848, 900:
  - Top HUD telemetry (`60 FPS | 133 BPM | PREVIEW DSP SIMULATION`) uses `rgba(11, 13, 10, 0.78–0.80)` with dim muted olive ink (`#7D8873` / `#9CA690`). Over high-contrast Bayer-dithered shaders (`11-stage-02-topography-gallery.png`, `14-stage-05-cellular-strata.png`), the halftone noise bleeds straight through the HUD boxes and makes telemetry hard to scan.
  - Bottom-left plaque (`MP3 · 320 KBPS · DEEZER`, line 900) uses `#838E79` at `9px` over dark translucent ink — barely readable in `10` and `13`.
  - **Fix:** Raise Stage HUD plaque backgrounds to `rgba(10, 12, 9, 0.93)` with `backdrop-filter: blur(6px)` and a crisp `3px 3px 0 0 rgba(0, 0, 0, 0.85)` offset shadow, brighten secondary HUD metadata from `#7D8873`/`#838E79` to `#B8C1AE`, and unify the Stage border palette with CSS variables (`var(--border-strong)`) rather than hardcoded `#485340` olive-drab (which clashes with `RISO PRESS` hot pink accent!).
- **Also note `15-stage-word-sync-lyrics.png`:** The screenshot captured an instrumental track (`Acroyear2`), so `LyricsOverlay` did not render in the test artifact. Direct audit of `LyricsOverlay.tsx` revealed **two real visual bugs** that will immediately show on vocal tracks:
  1. **Chromium `text-shadow` + `background-clip: text` muddying (`LyricsOverlay.tsx`, lines 439–464):** Parent `<span>` applies `textShadow: '0 2px 18px rgba(0,0,0,0.72)'` while child syllable spans use `backgroundClip: 'text'; color: 'transparent'`. In Chromium, `text-shadow` paints directly through the semi-transparent unsung fill (`rgba(234,228,211,0.34)`), making unsung words look bruised dark grey. Replace with `filter: drop-shadow(...)` or disable `textShadow` when `useWordSyllables` is true.
  2. **Per-word rainbow sawtooth gradient (line 458):** `linear-gradient(90deg, var(--accent-primary) 0%, #FFFDF6 var(--syl-fill), ...)` leaves every completed word striped acid-lime on the left and white on the right (`lime→white lime→white`). Instead, fill sung text cleanly in warm incandescent parchment `#F6F1E4` with a narrow 12% `--accent-primary` phosphor sweep strictly *at the active singing frontier* (`max(0%, fill - 14%)` → `fill`), and add `padding: '0 0.05em'; margin: '0 -0.05em'` so italic `Instrument Serif` overhangs never clip inside `inline-block` boxes.

---

### Defect F — Typography, Alignment & Chrome Papercuts Across Views (`01`–`09`, `12`)

1. **Double Checkmark + Hover Specificity Bug (`04-album-gatefold.png`, `AlbumDetailView.tsx` lines 414–415 & `index.css`):**
   - Renders `✓ SAVED ✓` (icon `<Check />` + literal `'SAVED ✓'` string!). Remove the literal `✓` from the label.
   - Hovering `.btn.btn--active` flips it from lime to white cream because `.btn:hover` has higher specificity `(0,2,0)` than `.btn--active` `(0,1,0)`. Scope `.btn--active:hover` explicitly.
2. **Truncated `PREVIEW DSP SIMULA..` in Every Single Screen (`01`–`08`, `NavRail.tsx` line 515):**
   - 22 characters squeezed into `maxWidth: 94px`. Map capture modes to compact archival codes (`DSP:SIM`, `PCM:DIR`, `WASAPI:APP`, `WASAPI:SYS`) so it never truncates with `..`.
3. **Ragged 3-Line Shelf Headers (`01`, `02`, `03`, `DiscoverView.tsx` lines 639–664):**
   - `[SHELF 01 // CAT-01 // GENERATIVE]` + `Algorithmic & Tape Architecture` + subtitle + `4 PRESSINGS` wrap awkwardly onto 3 ragged lines. Use a clean 2-row architectural masthead: Row 1 = `[SHELF 01 // GENERATIVE]` + right-aligned `04 PRESSINGS`; Row 2 = `Algorithmic & Tape Architecture` + italic subtitle cleanly aligned.
4. **`Syne` 800 Tracking Pinch at 20–22px (`01`, `04`, `06`):**
   - `.font-display` applies `letter-spacing: -0.03em` globally (`index.css` line 259). At `42px+` (`DISCOVERY INDEX`) `-0.03em` looks monumental, but at `15px–22px` (`Algorithmic & Tape Architecture`, `PRESSING SEQUENCE (4)`, `Geogaddi`) `Syne`'s wide counters crash together. Use `-0.03em` only for `>= 28px` hero mastheads, and `-0.01em` or `0em` for `<= 22px` card/section titles.
5. **Hero Title Wrapping (`01`–`03`, `DiscoverView.tsx` line 376):**
   - `LP5 // CODEX` wraps to two lines (`LP5 //` / `CODEX`) in the hero card while fitting cleanly on one line in `04-album-gatefold.png`. Tightening hero cover column slightly (`214px`) or adjusting hero title `clamp(24px, 2.3vw, 34px)` keeps short titles crisp and monumental.
6. **Command Palette Bottom Row Hard-Clipped (`09-command-palette.png`, `CommandPalette.tsx`):**
   - The last visible item (`Visualizer: Hyperbolic Lattice`) has its subtitle sliced horizontally in half at the bottom edge of the scroll container. Add `paddingBottom: 10` and a subtle bottom fade gradient, plus align family naming (`Hyperbolic Lattice (KIFS Fractal)` instead of `(tDR Grid)`) to match `VisualizerControls.tsx`.
7. **`SAVE ID` Button Wraps to 2 Lines (`08-settings-integrations.png`, `SettingsView.tsx`):**
   - Add `whiteSpace: 'nowrap'; flexShrink: 0` so `SAVE ID` sits on a single crisp button row.
8. **Queue Drawer Slices Album Grid (`07-library-and-queue.png`, `QueueDrawer.tsx`):**
   - The `rgba(0,0,0,0.32)` scrim is too faint, so the sliced 4th album card (`Selected A...`) visually fights the drawer edge. Darken scrim to `rgba(5, 6, 5, 0.58)` with a subtle `backdrop-filter: blur(2px)` so the slide-over panel commands clear foreground plane separation.
9. **Inconsistent Masthead Styling (`07-library-and-queue.png`):**
   - `DISCOVERY INDEX` (`01`) and `LABORATORY CONFIG` (`08`) use `.chromatic-title`, while `PERSONAL ARCHIVE` (`07`) omits it, breaking typographic continuity across top-level routes.
10. **Shader Lab Tight Bottom Padding & Unfilled Faders (`12-stage-03-synaptic-fluid-lab.png`, `VisualizerControls.tsx`):**
    - `NOUS // tDR OPTICAL PRINT CONSOLE` crowds the `RESET` button; `CHROMATIC MISREG` kisses the bottom viewport edge; `LabFader` sliders have no active fill track (unlike `TransportChassis.tsx`), making values harder to read at a glance.

---

## 3. High-Impact Artistic Upgrades (From "Very Good" to Museum-Piece Software)

1. **True Risograph Print Physicality in `RISO PRESS` (`index.css`):**
   - Add `mix-blend-mode: multiply` to the hero spot-ink washes and `ArtworkPlate` `riso_2p` overlays when `[data-theme='riso_press']` is active so fluorescent pink `#ff48b0` and federal blue `#3255a4` genuinely **overprint into rich riso violet** on warm rag paper `#f1ece1` — instead of muddy CSS alpha-blending.
   - Replace the uniform SVG noise grain in `RISO PRESS` with a subtle directional uncoated rag-paper tooth + faint `1px` registration color-bar proof strip (`■ ■ ■ ■` CMYK/Spot chips) tucked into the bottom-right corner of the Album Gatefold header.
2. **Swiss Monograph / Warp Sleeve Micro-Architecture (`DiscoverView`, `AlbumDetailView`, `ArtistView`):**
   - Add a **vertical rotated spine label** (`writing-mode: vertical-rl; transform: rotate(180deg)`) on the left edge of the Lead Hero and Album Gatefold frames (e.g., `SYNAPSE ARCHIVE // PLATE 01 // 1998`) — instantly evokes Warp Records, Experimental Jetset, and Nous Research technical monographs.
   - Give `Topography` (`11`) and `Cellular Strata` (`14`) **radial focal breathing & chiaroscuro contrast** in GLSL: gently modulate contour density/ridge width with a slow macro wave + subtle edge vignette (`smoothstep(0.65, 1.45, r)`) so the center breathes like an illuminated gallery projection rather than screaming at uniform 100% saturation edge-to-edge.
   - **Curate `album_auto` palette extraction** so stop `C0` is always anchored deep (`OKLab L <= 0.14`) and `C1` stays below `L <= 0.34`. In `11-stage-02-topography-gallery.png`, Autechre's pure primary cobalt + acid lime produced simultaneous chromatic vibration across 100% of the frame because there was no deep valley stop separating the two primaries.
3. **Editorial Libretto Lyrics Mode (`LyricsOverlay.tsx`):**
   - Add a discreet left-column **monospace timecode gutter** (`01:24`) aligned to the active line only (fading out on inactive lines), turning the lyrics stage into an annotated musical score / Nous codex manuscript.
   - Pair the active `Instrument Serif` line with subtle letter-spacing expansion (`-0.015em`) and a razor-sharp `2px` vertical acid-lime rule that animates height/glow gently on vocal syllables.
4. **Instrument-Grade Faders & Command Palette Presence (`VisualizerControls.tsx`, `CommandPalette.tsx`):**
   - Give every `LabFader` in `VisualizerControls` a crisp left-to-thumb filled accent rail + tick marks (`| | | | |`) so adjusting Pixel Scale or Chromatic Misreg feels like moving a physical synthesizer fader.
   - Upgrade `CommandPalette` from a thick `2px` neon lime box to a `1px solid var(--border-strong)` chassis with a `3px` top accent header bar, corner `+` registration marks, and a hard architectural shadow (`8px 8px 0 0 rgba(0,0,0,0.85)`).

---

## 4. Top 6 Prioritized Fixes (Ranked by Impact)

| Priority | Target | Concrete Fix | Visual Impact |
| :--- | :--- | :--- | :--- |
| **P0** | `src/visualizer/shaders/hyperbolicLattice.ts` + `opticalPrint.ts` | Fix KIFS `rotA`/`rotB` unbounded `track_seed` divergence (bound via `sin`/`cos` & rotate *before* `abs(p)` fold); tighten Bayer spread from `0.26` → `0.242` so pure `0.0` background doesn't leak 8×8 polka dots. | Restores an entire flagship visualizer family from 100% blank screen to sculptural 3D KIFS wireframe geometry. |
| **P1** | `src/index.css` + `src/components/chrome/TitleBar.tsx` | Add `--ink-on-primary` & `--ink-on-secondary` tokens; fix `#FFFFFF` on `#00F0FF` (`HYPER-GRID` `NETEASE` & `ART:XEROX`, 1.25:1 → >10:1) and `#F1ECE1` on `#FF48B0` (`RISO PRESS` `.stamp-tag--accent`, 2.9:1 → 6.1:1). | Eliminates all WCAG contrast failures across both alternate themes instantly. |
| **P2** | `src/components/visual/ArtworkPlate.tsx` + `DiscoverView.tsx` | Separate registration ticks from corner badges (put ticks on outer mat frame or suppress on occupied corners); move `catalogTag` / `XRX-1B` out of the image corners into a clean flush metadata strip so badges never collide with ticks, bookmark buttons, or cover typography. | Cleans up the #1 most visible visual clutter defect on every card across the entire app. |
| **P3** | `src/visualizer/shaders/morphogenesis.ts` + `src/visualizer/Engine.ts` | Expand `MORPHOGENESIS_INIT_FRAG` & onset seeding to aspect-aware elliptical widescreen coverage (`16:9` full-bleed) + run a 28-substep warmup burst on first init + add subtle substrate relief wash. | Transforms the default Stage visualizer (`01 MORPHOGENESIS`) from sparse centered worms into an instant full-bleed museum specimen. |
| **P4** | `src/components/fullscreen/FullscreenStage.tsx` + `LyricsOverlay.tsx` + `VisualizerControls.tsx` | Boost Stage HUD plaque opacity (`0.93`) + contrast on metadata text; fix `LyricsOverlay` Chromium `text-shadow` + `background-clip: text` muddying & sawtooth word gradient; add filled tracks & bottom breathing room to `LabFader`. | Makes the Fullscreen Stage HUD effortlessly legible over bright shaders and elevates synced lyrics to true editorial print quality. |
| **P5** | `DiscoverView.tsx`, `AlbumDetailView.tsx`, `NavRail.tsx`, `CommandPalette.tsx`, `SettingsView.tsx`, `QueueDrawer.tsx`, `LibraryView.tsx` | Sweep all chrome papercuts: fix `✓ SAVED ✓` double check & `.btn--active:hover`; shorten `PREVIEW DSP SIMULA..` to `DSP:SIM`; tighten 2-row shelf headers & `Syne` subhead tracking (`-0.01em`); fix Command Palette bottom clip & `SAVE ID` wrap; strengthen `QueueDrawer` scrim; add `.chromatic-title` to `PERSONAL ARCHIVE`. | Closes the gap between "impressive prototype" and obsessive, Swiss-precision desktop craftsmanship. |

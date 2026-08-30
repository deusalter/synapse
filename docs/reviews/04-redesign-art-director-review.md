# SYNAPSE Redesign — Final Creative Director & Visual Quality Audit

**Auditor Role:** Creative Director & Experimental Print/Digital Designer (Nous Research / Risograph Editorial / Warp Records / Museum-Grade Generative UI)  
**Scope:** Full visual inspection of screenshots `01`–`15` (`test-artifacts/screenshots/`) + source audit of `src/components/visual/AmbientCanvas.tsx`, `src/index.css`, `src/services/bridge.ts`, `src/components/fullscreen/LyricsOverlay.tsx`, and `src/visualizer/shaders/{opticalPrint,morphogenesis}.ts`.

---

## 1. Executive Verdict & Honest Score

### **Overall Score: 7.4 / 10** *(On the doorstep of **9.2 / 10** — held back by 6 specific, easily fixable defects)*

**Did SYNAPSE genuinely escape the "hacker terminal" look?**  
**YES — decisively.** The cold monochrome CLI chrome, bracketed labels, and sterile dashboard density are gone. In their place is a genuinely distinctive **Nous Research × Independent Risograph Monograph** identity:

- **What already hits 9/10:**
  - **Editorial Type Architecture:** Pairing upright + italic `Instrument Serif` (*Discover — Albums, pressings & sonic worlds*, *Algorithmic & Tape Architecture*, *Connections & Preferences*) with `Bricolage Grotesque` body copy and restrained `.chromatic-title` riso ink split feels editorial, literary, and warm.
  - **Tactile Print Surfaces:** The hard offset spot-ink drop shadows (`.print-plate--offset`), crisp hairlines, and flat ink-blocked CTAs (`Play Album`, Command Palette `09`, Settings cards `08`) avoid every generic SaaS/glassmorphism cliché.
  - **Risograph Zine (`02`) & Xerox Artwork (`03`):** World 2 (*Risograph*, uncoated cotton rag `#F4EDE0` + fluorescent rose-pink + medium cobalt) is an immediate visual signature. And the 1-bit **Xerox** cover filter in `03` (*LP5*, *Geogaddi*, *Replica*, *SAW 85-92*) looks straight out of a 1990s Warp / Emigre print archive.
  - **Fullscreen Generative Stage (`12`, `13`, `15`):** `Synaptic Fluid` in *Acid Riso* (`12`) and *Infrared Signal* (`15`) plus `Hyperbolic Lattice` in *Cobalt Xerox* (`13`) look genuinely museum-grade. The `Visual Studio` drawer (`12`) is remarkably calm and legible.

- **What drags it down from 9.2 to 7.4 (the brutal truth):**
  1. **The live `AmbientCanvas` backdrop has TWO compounding math bugs** that turn a supposed Nous Research dithered tapestry into **harsh horizontal corduroy/barcode stripes** with irregular rectangular pixel aliasing.
  2. **Floating metadata text directly over the live backdrop (`Total 27:02`, `Sort`, `Selected pressings`, `4 albums`) collapses into visual noise** and fails contrast across all three worlds.
  3. **Tiny `Pixelify Sans` numerals (`10px–11.5px`) are mushy and unreadable** — track durations (`8:39`, `02:55`), years (`2005`, `2017`), track indices, and stage HUD buttons (`1 2 3 4 5`) warp into blobs where `5` reads as `S` and `2` turns to static.
  4. **Leftover terminal `//` strings & tech-spec copy** (`LP5 // CODEX`, `NOUS // LATE NIGHT CODEX`, `INSTRUMENTAL // PURE DSP`, `async // 異次元`, `"pivotal node ... OKLab spot-ink synthesis"`) break the editorial spell immediately on first glance.
  5. **Word-Synced Lyrics (`15`) suffer a severe legibility collapse** where the bright incandescent white plume of `Synaptic Fluid` blasts right behind muted grey-white lyrics.
  6. **Morphogenesis (`10`) renders as sparse floating "fried-egg" dots** instead of lush interconnected Turing coral/labyrinths, and **Acid Garden (`03`)** shares too much indigo-purple in its backdrop with *Tapestry (`01`)*.

---

## 2. Deep-Dive Audit: `AmbientCanvas.tsx` Pixelated Backdrop

Inspecting screenshots `01`–`08` alongside `src/components/visual/AmbientCanvas.tsx` reveals **three concrete root causes** behind the distracting horizontal striping and flat monochrome feel:

### Bug A — Swapped Bit-Order in `bayer8()` Forces Horizontal Venetian-Blind Striping
Look at `src/components/visual/AmbientCanvas.tsx:42-51`:
```glsl
float bayer8(ivec2 p) {
  int x = p.x & 7;
  int y = p.y & 7;
  int v = 0;
  int xc = x ^ y;
  v |= ((y & 1) << 5) | ((xc & 1) << 4);
  v |= (((y >> 1) & 1) << 3) | (((xc >> 1) & 1) << 2);
  v |= (((y >> 2) & 1) << 1) | ((xc >> 2) & 1);
  return (float(v) + 0.5) / 64.0;
}
```
- **Why this breaks:** Putting `(y & 1) << 5` in the **most significant bit** (weight `32`) puts **every even row** in `[0.0, 0.5)` and **every odd row** in `[0.5, 1.0)`. Instead of an isotropic 2D checkerboard Bayer matrix (`[0, 2; 3, 1]`), it produces `[0, 1; 3, 2]` — literally turning the entire background into **alternating 1-row-on / 1-row-off horizontal scanline bars**! You can see this clearly across `01`, `02`, `03`, `04`, `05`, `06`, and `08`.
- **Exact GLSL Fix:** Swap `y` and `xc` in every bit pair so `xc = x ^ y` drives the MSB checkerboard:
```glsl
  v |= ((xc & 1) << 5) | ((y & 1) << 4);
  v |= (((xc >> 1) & 1) << 3) | (((y >> 1) & 1) << 2);
  v |= (((xc >> 2) & 1) << 1) | ((y >> 2) & 1);
```

### Bug B — Non-Integer `pixelSize = 2.5` + Half-Res Stretching Causes Moiré Rectangular Bricks
Look at `src/components/visual/AmbientCanvas.tsx:293-294, 335`:
```ts
const w = Math.max(320, Math.floor(window.innerWidth * 0.5));
const h = Math.max(200, Math.floor(window.innerHeight * 0.5));
...
const pixelSize = st.sensoryLevel === 'overdrive' ? 3.0 : st.sensoryLevel === 'hyperfocus' ? 2.0 : 2.5;
```
- **Why this breaks:** In the default **Rich** (`standard`) mode, `pixelSize = 2.5`. In the fragment shader, `floor(fragPx / 2.5)` produces alternating **2-texel and 3-texel wide/tall cells** (`2×2`, `2×3`, `3×2`, `3×3`), which are then stretched `2×` to CSS pixels (`4px` vs `6px` bricks!). Combined with Bug A, this creates ugly irregular dashed barcodes across the viewport.
- **Exact Fix:** Size the canvas directly to the exact virtual pixel grid so **1 WebGL texel = 1 exact square CSS pixel block** (`u_pixelSize = 1.0` in shader):
  - `Calm (hyperfocus)`: `cellCss = 3` (fine silk grain)
  - `Rich (standard)`: `cellCss = 4` (classic tactile Nous pixel tapestry)
  - `Vivid (overdrive)`: `cellCss = 5` or `6` (bold archival riso blocks)
  - Set `canvas.width = Math.ceil(window.innerWidth / cellCss)` and `canvas.height = Math.ceil(window.innerHeight / cellCss)` with `image-rendering: pixelated`. Result: **razor-sharp uniform square pixels**, zero aliasing, zero moiré, and ~4× lower GPU fill cost.

### Defect C — Color-World Differentiation & Value Range Compression
- In `01` (*Tapestry*) and `03` (*Acid Garden*), the backdrops look **nearly identical purple-indigo**. Why?
  1. `hyper_grid` (`Acid Garden`) has `#4248B9` Electric Indigo as `stops[2]` (`AmbientCanvas.tsx:186`) — the exact same hue family as Tapestry!
  2. `value` (`AmbientCanvas.tsx:119-127`) clusters in `[0.10..0.48]` across most of the canvas, so stops 3 & 4 (terracotta/ochre in Tapestry; orchid/chartreuse in Garden; sky-cobalt/sunflower in Risograph) barely appear except as tiny slivers on the far right edge (`05`, `06`, `08`).
- **Exact Fix:**
  - Remap `field` with `smoothstep(0.18, 0.82, field)` so organic painterly islands smoothly traverse stops 0→4 across the canvas (with a softer, curated edge composition rather than one corner hotspot).
  - Change `hyper_grid` `stops[2]` from `#4248B9` (indigo) to **`[0.122, 0.431, 0.369]` (`#1F6E5E` Botanical Emerald Teal)** so *Acid Garden* genuinely looks like an emerald/orchid/chartreuse xerographic terrarium, completely distinct from *Nous Tapestry*.
  - Reduce `ditherAmt` slightly (`mix(0.12, 0.20, u_intensity)`) once `bayer8` is fixed so the transitions read as woven textile dithering rather than harsh TV static.

---

## 3. World-by-World & Surface Contrast Audit

| World | Score | Visual Identity | Primary Contrast / Surface Issues |
|---|---|---|---|
| **Nous Tapestry (`01`, `04`, `05`, `06`, `08`)** | **7.5 / 10** | Strong indigo/cobalt/vermilion/cream palette; warm editorial plates. | Floating `--ink-muted` text (`Selected pressings`, `4 albums`, `Total 27:02`, `Sort`) is unreadable over the dithered backdrop. `Total 27:02` (`04`) and `Sort` (`05`) nearly vanish. |
| **Risograph Zine (`02`)** | **8.6 / 10** | Best-in-class identity! Uncoated cotton paper + fluorescent rose + cobalt offset shadows look like an authentic art book. | Horizontal striping in the pink/blue backdrop clashes behind `Selected pressings`, `4 albums`, and the naked transparent `Search` button (which looks unfinished next to the solid white `Refresh` button). |
| **Acid Garden (`03`)** | **6.8 / 10** | Crisp botanical slate cards + chartreuse-gold + **phenomenal Xerox 1-bit covers**. | Backdrop reads purple-indigo instead of botanical pine/viridian/orchid; titlebar's hot-pink `Xerox` pill fights the chartreuse `Garden` pill and the rainbow `Visualizer` button at bottom-right. |

### Specific Floating-Text Contrast Failures to Fix Immediately
- `src/components/views/DiscoverView.tsx`: `Curated Listening` (L103/211), `Selected pressings` (L423), `4 albums` (L541)
- `src/components/views/AlbumDetailView.tsx`: `Total 27:02` (L443)
- `src/components/views/ArtistView.tsx`: `Sort` (L369) & inactive discography filter pills (`Albums`, `EPs & Singles`, `Compilations`, `All`)
- **Recommended System Fix (`src/index.css`):**
  1. Add a subtle vertical reading veil on `.synapse-main` (`background: linear-gradient(180deg, color-mix(in srgb, var(--bg-void) 52%, transparent) 0%, color-mix(in srgb, var(--bg-void) 22%, transparent) 240px, color-mix(in srgb, var(--bg-void) 34%, transparent) 100%)`) so the pixel tapestry glows generously around cards without chewing through floating text.
  2. Give micro-labels sitting outside cards (`.canvas-caption` utility class) a subtle semi-opaque chip backing (`background: color-mix(in srgb, var(--bg-surface-solid) 76%, transparent); padding: 3px 8px; border: 1px solid var(--border-hairline); color: var(--ink-secondary);`).
  3. Upgrade the top-right `Search` button in `DiscoverView` from `.btn--ghost` to `.btn` so it matches `Refresh` in `01`/`02`/`03`.

---

## 4. Typography Audit: `Pixelify Sans` Misuse

`Pixelify Sans` is an expressive **display bitmap font** — at `10px–11.5px` it loses stroke clarity and turns numerals into blurry glyphs:
- **`04-album-gatefold.png`:** Track durations `8:39`, `5:49`, `7:13`, `5:21` look mangled (`5` reads like `S`, `7` collapses); `Total 27:02` and `MP3 · 320k` are strained.
- **`01` / `02` / `03` / `06`:** Release years (`2017 · Album`, `2005 · Album`, `1996 · Album`, `2002 · Album`) look jagged and cheapen the luxurious `Instrument Serif` + `Bricolage Grotesque` typography right above them.
- **`10` / `12` / `13` / `15` (Fullscreen Stage HUD):** In the floating transport dock, `02:55` (`15`) reads like `02:SS`! The circular preset buttons `1 2 3 4 5` and Visual Studio drawer numbers `01..05` (`12`) look blurred and uneven.

**Exact Typographic Rule to Enforce:**
- **`--font-mono` (`JetBrains Mono`, `font-variant-numeric: tabular-nums`)** for ALL:
  - Timestamps & durations (`00:12`, `08:39`, `Total 27:02`)
  - Release years & counts (`1998`, `2005 · Album`, `4 albums`)
  - Track numbers & preset indices (`1..4`, `01..05`, `1 2 3 4 5`)
  - Technical specs & keycaps (`MP3 · 320k`, `60 fps · 133 bpm`, `Ctrl+K`, `F`, `T`, `R`, `P`)
- **`--font-pixel` (`Pixelify Sans`)** reserved **strictly** for intentional decorative stamp tags & editorial kickers at `>= 12px` (`Featured Release`, `Curated Listening`, `Studio Preferences`, `Artist Monograph`) — and never below `12px`!

---

## 5. Leftover Terminal `//` Strings & Editorial Copy Audit

These strings immediately undercut the warm editorial redesign and must be purged:

| Screenshot(s) | File & Line | Current String | Recommended Editorial Replacement |
|---|---|---|---|
| `01`–`05`, `07`, `10`, `12`, `13` | `src/services/bridge.ts:353` (and SVG cover art) | `LP5 // CODEX` / `AUTECHRE // LP5 CODEX` | `LP5` (cover caption: `AUTECHRE — LP5`) |
| `01`–`03`, `07` | `src/services/bridge.ts:370` | `async // 異次元` | `async · 異次元` (or `async`) |
| `01`–`08` (Left Rail) | `src/services/bridge.ts:870` | `NOUS // LATE NIGHT CODEX` *(truncates to `NOUS // LATE NIGHT CO...`)* | `Late Night Tapestry` *(clean Title Case, zero truncation)* |
| `01`–`08` (Left Rail) | `src/services/bridge.ts:881` | `INSTRUMENTAL // PURE DSP` *(truncates to `INSTRUMENTAL // PURE ...`)* | `Instrumental Studies` *(warm, concise, zero DSP jargon)* |
| `05` | Artist fallback bio | `"...occupies a pivotal node in the SYNAPSE archival index... OKLab spot-ink synthesis, and spectral analysis."` | Concise archival liner-note prose focused on the artist's sound and catalogue, not internal shader math. |
| `08` | Settings status badge | `Audio: Preview DSP Simulation` | `Audio: Preview Engine` (soft amber/ochre pill instead of harsh red alarm outline) |

---

## 6. Fullscreen Stage, Visualizers & Lyrics Audit (`10`, `12`, `13`, `15`)

### 6.1 Word-Synced Lyrics Contrast Collapse (`15-stage-word-sync-lyrics.png`) — **HIGH SEVERITY**
- **What's broken:** The incandescent white/orange plume of `Synaptic Fluid` (*Infrared Signal*) cuts right across the bottom-left and lower-center of the lyrics column. Inactive lines (`Every pulse a printed frame...`, `Hold the rhythm in the ink...`, `Float above the paper grain...`) use translucent muted grey text (`opacity: 0.32..0.72` in `LyricsOverlay.tsx:449-453`) with zero protective scrim on the left half of the text block, making the lower verses **practically unreadable**.
- **Exact Fix (`src/visualizer/shaders/opticalPrint.ts:204-222` & `src/components/fullscreen/LyricsOverlay.tsx:380-454`):**
  1. In `opticalPrint.ts:209,221`: widen the feather start (`edgeStart = 1.0 - railWidth - 0.18`) and raise peak veil mix from `0.72` → `0.86` so even pure-white fluid peaks are tamed beneath the lyrics rail.
  2. In `LyricsOverlay.tsx`: apply a soft horizontal dark gradient backing on the lyrics container (`background: linear-gradient(90deg, transparent 0%, rgba(10, 9, 16, 0.48) 14%, rgba(10, 9, 16, 0.68) 100%)`), raise inactive upcoming opacity floor from `0.32` → `0.48`, and add a subtle soft shadow (`textShadow: '0 2px 16px rgba(6, 5, 12, 0.82)'`) on inactive/non-clipped lines.

### 6.2 Morphogenesis "Fried-Egg Dots" (`10-stage-01-morphogenesis.png`) — **MEDIUM-HIGH SEVERITY**
- **What's broken:** Compared to the monumental grandeur of `Synaptic Fluid` (`12`) and `Hyperbolic Lattice` (`13`), `Morphogenesis` (`10`) looks like sparse, disconnected polka-dots/bacteria floating in empty navy space.
- **Root Cause:** In `src/visualizer/shaders/morphogenesis.ts:80-83`, the lower half of `samplePearsonSpline` sits in the **Solitons / Mitosis dots regime** (`F=0.0300, k=0.0620` → `F=0.0367, k=0.0649`), which collapses initial labyrinth veins into isolated round spots during idle/early playback — compounded by a short 48-substep warmup (`Engine.ts:1331`).
- **Exact Fix:**
  - Retune `samplePearsonSpline` toward interconnected **Maze / Branching Coral / Fingerprint** parameters (`p0 = vec2(0.037, 0.060)`, `p1 = vec2(0.0545, 0.0620)`, `p2 = vec2(0.042, 0.0595)`, `p3 = vec2(0.029, 0.057)`) and increase the one-shot warmup in `Engine.ts:1331` from `48` → `144` substeps so frame #1 opens as a dense, sinuous organic Turing tapestry.

### 6.3 Hyperbolic Lattice Framing (`13-stage-04-hyperbolic-lattice.png`) — **LOW-MEDIUM SEVERITY**
- The Cobalt Xerox dithering is gorgeous, **but** the bottom apex of the raymarched form clips right off the bottom viewport edge, and its silhouette currently reads somewhat flat/rectangular (like a tilted striped cushion).
- **Exact Fix:** Pull camera distance back ~15% so the sculpture breathes cleanly inside the 16:9 gallery frame with clear margins top and bottom, and slightly increase hollow interior carving/folding depth so its non-Euclidean geometry reads unmistakably in 3D.

### 6.4 Minor Chrome Polish (TitleBar & Transport Visualizer CTA)
- **Transport `Visualizer [F]` Button (`01`–`08`):** The soft pastel rainbow gradient (`gold → coral → lavender-blue`) feels borrowed from a generic AI startup landing page and clashes with SYNAPSE's crisp flat spot-ink print aesthetic (especially in *Risograph* `02` and *Acid Garden* `03`). Replace it with a sharp two-plate risograph stamp: solid `--accent-primary` (or `--bg-inverted`) fill + crisp `1px` ink border + hard `3px 3px 0 var(--plate-shadow)` offset shadow.
- **TitleBar Accent Discipline (`03`):** When `Xerox` is active, its full-fill hot-pink pill competes with the chartreuse `Garden` world pill. Restyle the artwork filter pill as a neutral elevated button with a crisp `6px` accent dot when active so the active World remains the sole visual anchor in the top bar.

---

## 7. Top 6 Prioritized Surgical Polish Fixes

1. **Fix `AmbientCanvas.tsx` Bayer bit-order & integer pixel grid (BIGGEST VISUAL WIN):**  
   Swap `y` and `xc` in `bayer8()` (`(xc & 1) << 5 | (y & 1) << 4`, etc.), eliminate non-integer `pixelSize = 2.5` by sizing the canvas directly to `Math.ceil(w / cellCss)` (`cellCss = 3 / 4 / 5` for Calm / Rich / Vivid, `u_pixelSize = 1.0`), expand `field` contrast across all 5 stops, and replace `hyper_grid` `stops[2]` indigo with botanical emerald-teal (`#1F6E5E`).
2. **Protect Floating Text Contrast Over the Live Tapestry (`index.css` + views):**  
   Add a subtle top-down translucent reading veil on `.synapse-main`, wrap naked section micro-labels (`Selected pressings`, `4 albums`, `Total 27:02`, `Sort`) in subtle surface-backed chips with `--ink-secondary`, and switch `DiscoverView`'s transparent `Search` button from `.btn--ghost` to `.btn`.
3. **Replace Tiny `Pixelify Sans` Numerals with Tabular `JetBrains Mono`:**  
   Audit all `font-pixel` / `var(--font-pixel)` usages below `12px` across `AlbumDetailView`, `DiscoverView`, `ArtistView`, `SearchView`, `TransportChassis`, `FullscreenStage`, `LyricsOverlay`, and `VisualizerControls`. Use `var(--font-mono)` with `font-variant-numeric: tabular-nums` for every timestamp, duration, year, track index, BPM/FPS counter, and keycap; keep `Pixelify Sans` strictly for `>= 12px` decorative stamps/kickers.
4. **Fix Lyrics Legibility Collapse in Fullscreen Stage (`opticalPrint.ts` + `LyricsOverlay.tsx`):**  
   Boost the shader's safe-zone ink veil to `0.86` peak with a wider left feather (`-0.18`), add a soft horizontal gradient scrim behind `LyricsOverlay`, raise inactive lyric opacity floor to `0.48`, and add subtle soft text-shadow on non-clipped lines so bright fluid plumes never wash out the lyrics.
5. **Purge Leftover Terminal `//` Strings & Debug Jargon (`bridge.ts` + Settings):**  
   Rename `LP5 // CODEX` → `LP5`, `async // 異次元` → `async · 異次元`, `NOUS // LATE NIGHT CODEX` → `Late Night Tapestry`, `INSTRUMENTAL // PURE DSP` → `Instrumental Studies`, update SVG cover captions, replace `Audio: Preview DSP Simulation` with `Audio: Preview Engine`, and humanize the artist bio fallback copy.
6. **Elevate Morphogenesis (`morphogenesis.ts` + `Engine.ts`), Frame Hyperbolic Lattice, & De-Gradient the `Visualizer` CTA:**  
   Shift Morphogenesis's Pearson `(F, k)` spline from isolated Soliton/Mitosis dots to dense Turing Coral/Maze regimes with a `144`-substep warmup, pull Hyperbolic Lattice's camera back ~15% so it never clips the bottom edge, and replace the pastel gradient on the transport `Visualizer [F]` button with SYNAPSE's crisp flat spot-ink + hard offset shadow language.

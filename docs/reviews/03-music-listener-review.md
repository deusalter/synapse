# SYNAPSE Product & UX Review — Everyday Audiophile & ADHD Music Listener

**Reviewer Persona:** Everyday Audiophile & ADHD Music Listener (daily Spotify + Folia Major user evaluating SYNAPSE as a daily driver)  
**Scope Inspected:** Rendered screenshots [`01-discover-nous-codex.png`](file:///C:/Users/abhin/.t3/projects/synapse/test-artifacts/screenshots/01-discover-nous-codex.png) through [`15-stage-word-sync-lyrics.png`](file:///C:/Users/abhin/.t3/projects/synapse/test-artifacts/screenshots/15-stage-word-sync-lyrics.png), plus interactive UX components across `views/`, `chrome/`, `fullscreen/`, `stores/`, and backend session handling.  
**Verdict:** **7.8 / 10 — Genuinely compelling contender, not *quite* ready to replace Spotify + Folia Major full-time until 6 core daily-driver paper cuts are fixed.**

---

## Executive Take: Would I Switch Tomorrow?

Honestly? **I *want* to switch.** Opening SYNAPSE after years of Spotify's podcast-bloated algorithmic feed feels like stepping into an independent record shop run by Warp Records and a risograph print studio. Putting complete albums first, separating Studio LPs from EPs/Singles cleanly, building a persistent **Rabbit-Hole Trail** for associative ADHD listening, combining local FLAC with Spotify/NetEase/Deezer, and shipping a real-time WebGL2 generative stage that *doesn't* throw an ugly "No lyrics found" box at instrumental tracks — those are all bullseyes.

What holds me back from making SYNAPSE my sole daily driver right now isn't the vision or aesthetic (both are extraordinary) — it's **small, repeatable daily-driver ergonomics** that compound over a 6-hour listening day:
- A few **real functional bugs** (restored sessions resetting to `0:00` on Play, Shader `#4 Hyperbolic Lattice` rendering completely blank, fullscreen scrubbing firing `seek` on every drag tick, Spacebar getting hijacked by the last clicked button).
- Missing **desktop player muscle memory** (no right-click context menus, no drag-and-drop queue reordering, no Heart/Volume/1-click Translation controls in Fullscreen, no "Add Album to Playlist", no Follow Artist, unconfirmed destructive playlist/folder deletes).
- **`QUIET` (Hyperfocus) mode pulling its punches** — it turns off the dot grid and chromatic text shadow, but leaves blinking LEDs and a live animated spectrum meter running in your peripheral vision.

Fix the top 6 items below and SYNAPSE genuinely beats Spotify for album-focused listening and rivals Folia Major for minimalist focus — while offering a visual immersion stage neither of them can touch.

---

## 1. Album-First Discovery & Navigation Flow

### What Works Effortlessly
- **Discover Broadsheet (`01`, `02`, `03`):** The 60/40 hero split (`LP5 // CODEX` + `PLAY ENTIRE ALBUM` + `OPEN GATEFOLD` + `ARTIST ARCHIVE` + Bookmark alongside secondary pressings `02–04`) treats music like physical artifacts instead of disposable "content." **Riso Press (`02-discover-riso-press.png`)** is a standout daytime theme — warm uncoated rag paper that's easy on the eyes without sterile white glare.
- **Album-First Search (`06-search-album-first.png`):** Searching `"Boards"` puts `01 // ALBUMS` (`Geogaddi` with direct `PLAY LP` and `GATEFOLD` buttons) at the very top, followed by `02 // ARTISTS`, `03 // TRACKS`, and `04 // PLAYLISTS`. That single decision solves my #1 daily annoyance with Spotify (typing an album name and having to dodge random user playlists and singles).
- **Gatefold Album Detail (`04-album-gatefold.png`):** Crisp pressing metadata strip (`YEAR`, `TYPE`, `TRACKS`, `TOTAL RUNTIME`, `LABEL`, `PROVIDER`), multi-disc grouping (`DISC 01` / `DISC 02`), per-cover print mode toggles (`RAW / BAYER / XEROX / RISO`), and clicking any track plays it *in full album context* (`playTrack(track, album.tracks, flatIndex)`).
- **Artist Discography (`05-artist-discography.png`):** Cleanly separated tabs with exact counts — `STUDIO ALBUMS`, `EPS & SINGLES`, `COMPILATIONS & LIVE`, `ALL RELEASES` — plus `NEWEST FIRST` / `CHRONOLOGICAL` / `A-Z` sorting and a `RABBIT HOLE` Related Artists column. Miles cleaner than Spotify's "Popular Releases" mashup.
- **Rabbit-Hole Trail (`NavRail.tsx`):** As someone with ADHD who routinely starts at Autechre, jumps to Boards of Canada, falls into Ryuichi Sakamoto, and forgets which album I was originally going to play — having a visible breadcrumb trail in the left rail is a *brilliant* product idea.

### Friction Points & Dead Clicks Found
1. **Dead clicks in Search result telemetry bar (`06-search-album-first.png`, `SearchView.tsx` L457–470):** The top-right strip `01 ALBUMS (1)  02 ARTISTS (1)  03 TRACKS (4)  04 PLAYLISTS (0)` looks unmistakably like interactive filter tabs or section jump links — **but they are static `<span>` elements**. On a broad query with 10+ albums and artists, clicking `03 TRACKS` does nothing; you have to scroll manually past two full card grids.
2. **No Recent Searches (`SearchView.tsx` L321–435):** When Search is empty, you only get hardcoded `CURATED_QUERIES`. During a crate-digging session, I constantly revisit my last 5–8 searches.
3. **Track row click ergonomics across Search / Album / Artist / Library / Discover:**
   - **No dead clicks** — every track row fires `playTrack(...)` on single-click, which is snappier than Spotify's double-click requirement.
   - **However**, clicking the *currently playing* track row restarts it from `0:00` instead of toggling Play/Pause, and there is no hover play/pause glyph replacing the track number (`01`) so affordance relies purely on row highlight.
   - **Inconsistent row actions:** `DiscoverView.tsx` Chart Tracks ledger (L841–868) omits the `AddToPlaylistButton` that exists on Search, Album, Artist, and Library rows.
   - **No "Add to End of Queue" on any track row:** Track rows only expose `Queue Next` (`ListEnd`), never `Add to Queue (End)`. (And in `AlbumDetailView.tsx` L599, the tooltip says `Queue Next (+Q)`, advertising a `+Q` hotkey that doesn't exist.)
   - **Double toast on `QUEUE ALL` (`AlbumDetailView.tsx` L112–123):** `handleQueueAll` loops `bridge.queueAddEnd` and calls store `queueAddEnd` on the last track, firing *both* `"Added to queue: Vose In"` and `"Queued all 4 tracks from 'LP5 // CODEX'"`. There is also no **"Play Album Next"** action.
4. **Minor UI / Navigation quirks spotted in screenshots:**
   - **Duplicate checkmark on Saved button (`04-album-gatefold.png`, `AlbumDetailView.tsx` L414–415):** Renders `<Check size={13} />` *and* the literal string `SAVED ✓`, producing **`✓ SAVED ✓`**.
   - **Catalog badge collision on artwork (`01`, `04`, `06`):** `ArtworkPlate` stamps `WARP-066` / `WARP-101` directly on top of sleeves that already have printed top-left catalog text, and on smaller cards the top-right bookmark button overlaps the corner registration tick.
   - **No Follow / Bookmark Artist (`ArtistView.tsx`):** You can save albums, heart tracks, and make playlists, but you cannot follow/bookmark an artist into your Library Vault.
   - **Rabbit-Hole Trail reordering (`navigationStore.ts` L53–70, `NavRail.tsx` L82–89):** Jumping back to an earlier breadcrumb removes and re-appends it to the bottom of the trail (shuffling your path history), and hitting Back/Forward also mutates the trail. Also, once you visit any album/artist, `INDEX // DISCOVER` vanishes from the trail.
   - **30s Preview vs. Full Stream ambiguity (`04`, `05`, `06`, `07`):** Deezer tracks show a `PREVIEW` / `30S` stamp while still displaying full runtime (`8:39`). Before I commit to an album listen, it should be crystal clear whether SYNAPSE will play a full stream (Spotify/NetEase/Local FLAC) or cut off at 30 seconds — with a 1-click prompt to connect Spotify/NetEase or resolve a full source.

---

## 2. Everyday Music Player Ergonomics

### Playback Controls & Scrubbing (`TransportChassis.tsx` vs. `FullscreenStage.tsx`)
- **Transport Chassis (`01–08`):** Clean, legible, zero-jitter scrubbing (`isScrubbing` + `scrubMs` + `commitScrub`), crisp tabular-nums timestamps, clickable title -> Album Gatefold, clickable artist -> Artist Archive, inline Heart, Queue count pill, and unmistakable `[F] STAGE` CTA.
- **Gaps I feel immediately:**
  - **Fullscreen scrubber regression (`FullscreenStage.tsx` L708–717, L951–960):** Unlike `TransportChassis`, Fullscreen calls `void seek(nextMs)` on every single `onChange` tick while dragging — guaranteeing audio stutter when scrubbing in Fullscreen.
  - **Tiny 78px volume fader (`TransportChassis.tsx` L463)** with no mouse-wheel scroll adjustment and no `ArrowUp`/`ArrowDown` keyboard volume control. Late-night audiophile listening needs smooth fine-grain control.
  - **No click-to-toggle Remaining Time** (`-08:36`) on the duration counter.
  - **Non-interactive format stamp (`MP3` / `FLAC` / `PREVIEW`):** Clicking the audio format badge on the transport bar does nothing; it would be a natural entry point to see sample rate, bit depth, DSP tap, and output device.

### Queue Management (`07-library-and-queue.png`, `QueueDrawer.tsx`)
- **Highlight:** Having **`SAVE AS PLAYLIST`** built straight into the Signal Queue drawer (with auto-dated `QUEUE // YYYY-MM-DD` naming) is a killer feature for ADHD listeners who improvise great 2-hour sessions on the fly.
- **Friction:**
  - **No drag-and-drop reordering** — clicking `22×22px` up/down arrows repeatedly to reorder a 15-track queue feels tedious.
  - **Boundary bug on Move Up (`QueueDrawer.tsx` L428–433):** The first track in `UP NEXT` (`queueIndex + 1`) checks `disabled={index <= 0}` instead of `index <= queueIndex + 1`. Clicking ↑ on the very next track swaps it *above* the currently playing song into `EARLIER IN SEQUENCE`.
  - **No confirmation or Undo on `CLEAR`:** Positioned right next to `SAVE AS PLAYLIST`; one misclick wipes your whole queue permanently.
  - **No total remaining queue duration** (e.g., `3 QUEUED · 18:23`).

### Saving Albums, Playlists & Library Vault (`07-library-and-queue.png`, `LibraryView.tsx`, `_shared.tsx`, `PlaylistDetailView.tsx`)
- **Highlights:** Inline `+ NEW` playlist creation in `NavRail`, and inline `NEW PLAYLIST` creation inside `AddToPlaylistButton` (`_shared.tsx` L295–319) mean zero context switches when curating.
- **Friction:**
  - **Unconfirmed destructive deletes in `LibraryView.tsx`:** Clicking the trash button on a playlist card (`LibraryView.tsx` L847) or `REMOVE` on a local music folder (`L995`) immediately executes with **zero confirmation** (in contrast to `PlaylistDetailView.tsx`, which properly uses a two-step `CONFIRM DELETE` guard).
  - **No "Add Entire Album to Playlist":** For an album-first player, having to add tracks individually one by one is a noticeable omission.
  - **No sort controls in Library Vault:** Saved Albums and Liked Tracks can be text-filtered, but not sorted by Recently Added, Artist, Release Year, or Title. Local Albums in `LibraryView` (`L1099`) also render artist names as plain `<div>` text instead of clickable artist links, and lack a Save/Bookmark button.
  - **`AddToPlaylistButton` popover UX (`_shared.tsx` L216–293):** Always opens downward (can clip behind the Transport Chassis on bottom rows) and doesn't indicate whether the track is already in a given playlist (making accidental duplicates easy).
  - **No Right-Click Context Menus anywhere:** On desktop Spotify and Folia Major, right-clicking any track or album is automatic muscle memory.

### Keyboard Shortcuts (`App.tsx`, `CommandPalette.tsx`, `FullscreenStage.tsx`)
- **Highlight:** `Ctrl+K` / `/` **Command Palette (`09-command-palette.png`)** with live album/artist/track search + theme/shader switching is *fantastic* — one of SYNAPSE's strongest advantages over Spotify.
- **Critical Friction & Bugs:**
  1. **Spacebar focus trap (`App.tsx` L157–162):** `if (e.target instanceof HTMLButtonElement) return;` means that after clicking *any* button (Play, Bookmark, a Discography tab, a NavRail item), focus remains on that button — so hitting `Space` to pause music **re-clicks the last button** instead of pausing playback!
  2. **Missing everyday hotkeys:** No `Alt+←` / `Alt+→` (or mouse Back/Forward side buttons) for history navigation, no `↑` / `↓` for volume, no `S` (Shuffle) / `R` (Repeat), no Like/Heart hotkey, and no `?` **Shortcuts Cheat Sheet** overlay so users can learn existing keys (`F`, `Q`, `M`, `Shift+←/→`, `1-5`, `P`, `C`, `L`, `H`).
  3. **Key leakage in Fullscreen:** Pressing `Q` while in Fullscreen (`zIndex: 200`) bubbles to `App.tsx` and opens `QueueDrawer` (`zIndex: 80`) invisibly behind the stage.

### Local Folder Scanning & Session Restoration (`LibraryView.tsx`, `db.rs`, `commands/mod.rs`)
- **Local Folder Scanning:** Multi-format support (FLAC/WAV/MP3/OGG/M4A/Opus), embedded artwork + `.lrc` sidecar lyrics, and dual progress bars in `LibraryView` and `NavRail` are great. The main missing ergonomic piece is **live filesystem auto-watching** so dropping a new Bandcamp FLAC album into your folder indexes automatically without clicking `RESCAN ALL`.
- **Session Restoration — Real Bug Found (`src-tauri/src/commands/mod.rs` L57–66, L493, L560–565):**
  - On shutdown/every 5s, SYNAPSE persists the queue, current track, volume, and exact `position_ms`, and thoughtfully restores paused on boot so it never blasts audio unexpectedly.
  - **The bug:** When you press Play after reopening the app, `toggle_play_pause_inner` sees `backend == ActiveBackend::None` and calls `start_playing_resolved(tr)` — which **hard-resets `rt.snapshot.position_ms = 0`**! So if you paused 6 minutes into a 14-minute post-rock or classical piece, the scrubber *shows* `06:00` on boot, then snaps back to `00:00` the instant you hit Play.

### ADHD-Friendly Focus vs. Cognitive Maximalism Balance (`01`, `02`, `03`, `TitleBar.tsx`, `index.css`)
- **Love the intent:** The **3-tier Sensory Dial (`QUIET / STD / MAX`)** right in the titlebar is genuinely thoughtful neurodivergent design.
- **Where it falls short right now:** Inspecting `src/index.css` (L106–110, L236–238), `QUIET` (`hyperfocus`) only removes the background dot grid, lowers grain (`0.055 → 0.015`), and zeros chromatic text shadow (`--misreg-x: 0`). It leaves **every moving/blinking distraction active**:
  - `MiniTelemetry` in the bottom-left `NavRail` keeps animating bars and scrolling waveform spikes in your peripheral vision at all times.
  - `.led-live` elements keep blinking across the TitleBar, Transport `[F] STAGE` button, and playing indicators.
  - The 36px `TitleBar` packs **17+ micro-controls** across the top edge (`< >`, brand, `SEARCH/CMD`, `CODEX|RISO|GRID`, `QUIET|STD|MAX`, `ART:RAW`, 5 provider LEDs `LOC|SPT|NTE|LFM|DSC`, window controls).
  - Every card and container retains registration crosshairs (`+`), barcodes, and archival codes (`EDITION // 01`, `CAT-01 // GENERATIVE`, `SYN-VAULT-26`).
  - **Fix for true ADHD balance:** `STD` and `MAX` should stay gloriously maximalist, while **`QUIET` (Hyperfocus)** should genuinely calm the peripheral field — pausing `MiniTelemetry` & blinking LEDs, softening borders, and hiding decorative barcodes/stamps.

---

## 3. Fullscreen Immersion (Instrumental vs. Lyrics)

### Instrumental / Pure Gallery Mode (`10` through `14`)
- **When it hits, it is *unreal*:** Look at [`12-stage-03-synaptic-fluid-lab.png`](file:///C:/Users/abhin/.t3/projects/synapse/test-artifacts/screenshots/12-stage-03-synaptic-fluid-lab.png) (Synaptic Fluid in Acid Riso), [`14-stage-05-cellular-strata.png`](file:///C:/Users/abhin/.t3/projects/synapse/test-artifacts/screenshots/14-stage-05-cellular-strata.png) (Cellular Strata in Infrared Signal), and [`11-stage-02-topography-gallery.png`](file:///C:/Users/abhin/.t3/projects/synapse/test-artifacts/screenshots/11-stage-02-topography-gallery.png) (Topography in Album Auto). They feel like living risograph/plotter museum installations rather than cheesy Winamp presets.
- **Zero awkward "No Lyrics" emptiness:** For instrumental tracks (`Acroyear2`), SYNAPSE automatically drops into `INSTRUMENTAL // GALLERY`, centers the shader 100%, auto-hides the minimal bottom HUD after 3.5 seconds, and hides the mouse cursor (`cursor: 'none'`). Putting this on a second monitor while working or deep-listening in the dark beats Spotify and Folia Major hands down.
- **Concrete Immersion Breakers Observed:**
  1. **Shader #4 (`Hyperbolic Lattice`) renders completely BLANK (`13-stage-04-hyperbolic-lattice.png`):** Screenshot 13 shows `04 HYPERBOLIC LATTICE | PAL:CYANO | 60 FPS` rendering nothing but a flat dark-blue dithered dot screen — zero fractal lattice geometry! Cycling `1 → 2 → 3 → 4 → 5` and hitting an empty blue void on `4` immediately breaks immersion.
  2. **Morphogenesis (`10-stage-01-morphogenesis.png`) feels sparse:** Compared to the full-bleed impact of Shaders `02`, `03`, and `05`, `01` renders scattered small lime rings in a dark circle; richer initial seeding or denser reaction-diffusion fronts would make the default shader feel immediately breathtaking.
  3. **Forced Bayer dithering on Fullscreen album art (`FullscreenStage.tsx` L589 & L861):** `mode={artworkMode === 'raw' ? 'bayer' : artworkMode}` overrides the user's `ART:RAW` preference. On the 48×48 bottom-left plaque in screenshots `10–14`, this crushes the album cover into unreadable green/blue mosaic noise.
  4. **Missing in-stage essentials:** Inside Fullscreen, you **cannot Heart/Like the current track, adjust Volume, toggle Shuffle/Repeat, or peek at Up Next** without hitting `Esc` and leaving Fullscreen.

### Lyrics Immersion (`LyricsOverlay.tsx`, `FullscreenStage.tsx`, and Screenshot `15`)
- **Screenshot Capture Gap (Candid Note):** [`15-stage-word-sync-lyrics.png`](file:///C:/Users/abhin/.t3/projects/synapse/test-artifacts/screenshots/15-stage-word-sync-lyrics.png) was captured while `Acroyear2` (an instrumental track) was still playing in `INSTRUMENTAL // GALLERY` mode — so the rendered Mode A 36%/64% lyrics split was not visually captured in the test run and needs a dedicated vocal-track visual verification pass.
- **Code Audit of `LyricsOverlay.tsx` + Mode A (`FullscreenStage.tsx`):**
  - **Strong engineering:** Sub-frame 60–144fps `requestAnimationFrame` interpolation driving `--syl-fill` and `--syl-lift` directly on DOM nodes (zero React re-renders per frame), golden-ratio active line positioning (`38%`), 4.2s manual scroll grace period so you can read ahead without fighting auto-scroll, CJK-aware typography sizing, `INSTRUMENTAL INTRO` / `INTERLUDE` breath indicators, and smart shader safe-zone shifting (`focalOffsetX: -0.22`, `veilStrength: 0.9`).
  - **Daily-Driver Friction in Lyrics Mode:**
    1. **Translations & Romanization toggles are buried inside `[C]` Shader Lab (Section 05):** If I'm listening to Faye Wong, Ryuichi Sakamoto, or Japanese/Korean tracks, I shouldn't have to open a 320px shader engineering drawer and scroll past 4 sliders just to toggle Translations or Romanization. Put 1-click **`TR`** and **`ROM`** pills directly on the top-right lyrics provenance bar (plus `T` / `R` hotkeys).
    2. **No "Lock Gallery Mode" across track changes (`FullscreenStage.tsx` L97–110):** If I press `[L]` to hide lyrics so I can focus on visuals while working to vocal music, the next track unconditionally resets `lyricsVisible` back to `true` — forcing lyrics back on screen every 3 minutes.
    3. **No Lyrics Timing Offset (`-0.5s / +0.5s`) nudge:** Community LRCLIB / NetEase / local `.lrc` timings frequently drift 0.5–2s between album pressings and remasters. A tiny offset stepper persisted per track turns "annoyingly out-of-sync" into effortless.
    4. **Click-to-seek edge cases (`LyricsOverlay.tsx` L212–220, L377–445):** Clicking a lyric line while paused seeks without resuming playback, and placing `userSelect: 'text'` inside a `<button onClick>` means you cannot highlight/copy a favorite lyric line without accidentally seeking.
    5. **No windowed (non-fullscreen) Lyrics view:** Sometimes I'm coding or writing in a split-screen desktop layout and just want a **Lyrics tab next to Signal Queue** in the right slide-over drawer without hijacking my entire monitor.

---

## 4. Top 6 Concrete UX Improvements to Beat Spotify & Folia Major Daily

Ranked by real everyday impact for an audiophile & ADHD listener:

### 1. Fix Core Playback & Input Reliability (Session Resume, Fullscreen Scrubbing, Spacebar Trap)
- **Session Resume (`src-tauri/src/commands/mod.rs`):** When `toggle_play_pause_inner` resumes a restored session (`ActiveBackend::None`), seek to the restored `position_ms` after loading the stream instead of resetting to `0:00`.
- **Smooth Fullscreen Scrubber (`FullscreenStage.tsx`):** Port `TransportChassis`'s `isScrubbing` / `commitScrub` pattern to both Mode A and Mode B scrubbers so dragging doesn't spam `seek()` and stutter audio.
- **Global Spacebar & Navigation Keys (`App.tsx`):** Stop letting focused UI buttons steal `Space` from Play/Pause (blur click-activated buttons or only yield `Space` to form controls/explicit keyboard focus), add `Alt+←/→` + mouse side-button Back/Forward, `↑/↓` volume, and a `?` Keyboard Shortcuts cheat sheet.

### 2. Repair Shader #4 (`Hyperbolic Lattice`) & Complete Fullscreen Ergonomics
- **Fix `04 HYPERBOLIC LATTICE`** so it renders visible folded fractal geometry instead of a blank blue dither field (`13-stage-04-hyperbolic-lattice.png`), and re-capture `15-stage-word-sync-lyrics.png` on an active word-synced vocal track.
- **Elevate Fullscreen Lyrics & Gallery controls:**
  - Add 1-click **`TR`** (Translations), **`ROM`** (Romanization), and **`±0.5s`** sync offset pills directly on the top-right lyrics bar (not buried inside `[C]` Shader Lab).
  - Remember the user's `[L]` **Gallery vs. Lyrics** preference across track changes (with an explicit `AUTO / GALLERY LOCK` toggle).
  - Add **Heart/Favorite**, **Volume**, and **Queue Peek** controls to the Fullscreen HUD, and respect `ART:RAW` instead of forcing Bayer dither on the 48px artwork plaque.

### 3. Make `QUIET` (Hyperfocus) a True ADHD Sanctuary & De-Clutter the TitleBar
- When `data-sensory="hyperfocus"` (`QUIET`) is active, actually eliminate peripheral motion and visual noise: pause/collapse the animated `MiniTelemetry` meter in `NavRail`, disable `.led-live` blinking animations, and hide decorative barcodes/registration crosshairs.
- Streamline the 17-control `TitleBar` by grouping `ART` dither mode + provider LEDs (`LOC/SPT/NTE/LFM/DSC`) into a cleaner status indicator popover while keeping `CODEX/RISO/GRID` and `QUIET/STD/MAX` immediately reachable.

### 4. Add Desktop Player Muscle Memory: Right-Click Menus, Drag-and-Drop Queue & Safe Deletes
- Add a unified **right-click context menu** on every track row and album card: `Play Now`, `Play Next`, `Add to End of Queue`, `Add to Playlist`, `Go to Album`, `Go to Artist`, `Save/Heart`, and on albums `Play Album Next` + `Add Entire Album to Playlist`.
- Upgrade `QueueDrawer`: add **drag-and-drop reordering**, fix the Move-Up boundary bug on the first "Up Next" track (`index <= queueIndex + 1`), show total remaining queue time, and add an **Undo toast** on `CLEAR`.
- Add confirmation prompts (or Undo toasts) before deleting playlists or removing local music folders in `LibraryView.tsx`.

### 5. Close Search, Artist & Library Ergonomic Gaps + Add a Windowed Lyrics Drawer Tab
- Turn Search's `01 ALBUMS / 02 ARTISTS / 03 TRACKS / 04 PLAYLISTS` counters (`SearchView.tsx` L457–470) into **clickable filter / jump-to-section tabs**, and persist **Recent Searches** in the empty Search state.
- Add **Follow / Save Artist** on `ArtistView` + a Saved Artists tab and **Sort controls** (`Recently Added`, `Year`, `Artist`, `Title`) in `LibraryView`.
- Add a **`LYRICS` tab inside the right slide-over drawer** alongside `SIGNAL QUEUE` so you can glance at synced lyrics & translations in a half-screen work window without entering Fullscreen.

### 6. Audiophile Clarity: Full Stream vs. 30s Preview Transparency & Auto-Watching Local Folders
- Make `30s PREVIEW` vs. `FULL STREAM` / `LOSSLESS FLAC` status unmistakable *before* pressing Play, with a 1-click prompt to authenticate Spotify/NetEase or prefer local lossless matches when available.
- Add background filesystem watching for mounted local music folders so newly downloaded albums appear automatically without manual rescans, plus click-to-toggle **Remaining Time (`-03:42`)** and mouse-wheel volume control on the Transport Chassis.

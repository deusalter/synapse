import { audioStreamBridge } from '../../../services/audioStream';
import type { FontOption } from '../../../services/fontCatalog';
import type { TimedLine } from '../lyricTimeline';
import {
  CUE_LILT,
  CUE_PUNCH,
  CUE_SHOUT,
  CUE_TRAIL,
  MOTION_PRESETS,
  type LineExpr,
  type MotionParams,
} from './lyricExpression';
import type { LyricTextStyle } from './lyricsPrefs';

/* ============================================================================
   LYRIC MOTION ENGINE
   Runs inside the overlay's single requestAnimationFrame loop and writes only
   transforms, clip-paths, CSS variables and (for variable fonts) per-word
   font-variation-settings straight onto DOM nodes. React never re-renders per frame.

   What drives each word:
   - word timing: attack speed (quick words snap), sustained notes swell, widen,
     soften and bloom for as long as they are held, then exhale;
   - the text: "!" punches, "?" lifts and tilts, "..." drifts and lets go slowly,
     ALL CAPS hits heavier; repeated lines ripple the other way and grow;
   - live audio: energy scales the swell, detected kicks bump the line, push the
     riso misregistration and flare the glow.
   ============================================================================ */

const CLIP_HIDDEN = 'inset(0 100% 0 0)';
const CLIP_FULL = 'inset(-0.5em -0.5em -0.5em -0.5em)';
const AXIS_STEP_WGHT = 12;
const AXIS_STEP_WDTH = 2;
const AXIS_STEP_SOFT = 10;

type Axes = NonNullable<FontOption['axes']>;

interface WordRT {
  w: HTMLElement;
  lit: HTMLElement;
  startMs: number;
  endMs: number;
  durMs: number;
  cue: number;
  hold: number;
  quick: boolean;
  order: number;
  /** Alternating sign for Kinetic choreography. */
  sign: number;
  /** Layout width (px) and visual-line bucket, for pushing neighbours aside. */
  widthPx: number;
  row: number;
  p: number;
  state: string;
  locked: boolean;
  // Last computed motion (decayed from on exit)
  y: number;
  x: number;
  s: number;
  r: number;
  wg: number;
  wd: number;
  soft: number;
  wonk: number;
  gl: number;
  /** Plate: px per side the block widens to keep up with axis growth. */
  grow: number;
  // Last written values
  tf: string;
  fvs: string;
  glW: number;
  growW: number;
}

interface ExitGroup {
  words: WordRT[];
  t0: number;
  lineEl: HTMLElement | null;
  lineY: number;
  lineS: number;
  releaseMs: number;
  stagger: number;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(x: number): number {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
}

/** Alpha-function impulse: 0 at t=0, peaks at 1 when t=T, then decays. */
function impulse(t: number, T: number): number {
  if (t <= 0) return 0;
  const k = t / T;
  return k * Math.exp(1 - k);
}

/** Width growth of a face per unit of each axis, measured once per family. */
interface AxisGrowth {
  perWght: number;
  perWdth: number;
}
const growthCache = new Map<string, AxisGrowth>();

function measureAxisGrowth(family: string, restWeight: number, axes: Axes): AxisGrowth {
  const key = `${family}|${restWeight}`;
  const cached = growthCache.get(key);
  if (cached) return cached;
  const probe = document.createElement('span');
  probe.textContent = 'Hamburgefonstiv sung';
  probe.style.cssText =
    'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;font-size:100px;letter-spacing:0;';
  probe.style.fontFamily = family;
  probe.style.fontWeight = String(restWeight);
  document.body.appendChild(probe);
  const widthAt = (fvs: string) => {
    probe.style.fontVariationSettings = fvs;
    return probe.getBoundingClientRect().width;
  };
  const base = widthAt('') || 1;
  let perWght = 0;
  let perWdth = 0;
  if (axes.wght) {
    const hi = Math.min(axes.wght[1], restWeight + 200);
    if (hi > restWeight) perWght = (widthAt(`"wght" ${hi}`) / base - 1) / (hi - restWeight);
  }
  if (axes.wdth) {
    const hi = Math.min(axes.wdth[1], 115);
    if (hi > 100) perWdth = (widthAt(`"wght" ${restWeight}, "wdth" ${hi}`) / base - 1) / (hi - 100);
  }
  probe.remove();
  const growth = { perWght: Math.max(0, perWght), perWdth: Math.max(0, perWdth) };
  // Only cache real measurements (a face that has not loaded yet reads as fallback)
  if (document.fonts?.check(`${restWeight} 100px ${family}`)) growthCache.set(key, growth);
  return growth;
}

export class LyricMotionEngine {
  private params: MotionParams = MOTION_PRESETS.expressive;
  private textStyle: LyricTextStyle = 'ink';
  private axes: Axes | null = null;
  private restWeight = 400;
  private family = '';
  private growth: AxisGrowth = { perWght: 0, perWdth: 0 };

  private words: WordRT[] = [];
  private exiting: ExitGroup[] = [];
  private lineEl: HTMLElement | null = null;
  private line: LineExpr | null = null;
  private lineT0 = 0;
  private dir = 1;
  private lineY = 0;
  private lineS = 1;
  private lineTf = '';
  private lineMis = -1;

  private lastNow = -1;
  private energy = 0.4;
  private kickEnv = 0;
  private kickAvg = 0;
  private lastKickAt = 0;

  configure(
    params: MotionParams,
    textStyle: LyricTextStyle,
    axes: Axes | null,
    restWeight: number,
    family: string
  ): void {
    this.params = params;
    this.textStyle = textStyle;
    this.axes = axes && (axes.wght || axes.wdth || axes.SOFT) ? axes : null;
    this.restWeight = restWeight;
    this.family = family;
  }

  /**
   * Points the engine at the newly active line. With `rebuild` the current line is
   * reset in place (options changed); otherwise it is released with an exit motion.
   */
  setLine(
    row: HTMLElement | null,
    timed: TimedLine | null,
    expr: LineExpr | null,
    now: number,
    rebuild: boolean
  ): void {
    const nextLineEl = row?.querySelector<HTMLElement>('.lyr-text') ?? null;

    if (rebuild) {
      this.resetAll();
    } else {
      // Evict any still-exiting group targeting the incoming DOM node BEFORE binding `this.words`,
      // so a quick backward seek can never have its active sweep wiped by a finishing ExitGroup!
      if (nextLineEl) {
        for (let g = this.exiting.length - 1; g >= 0; g--) {
          if (this.exiting[g].lineEl === nextLineEl) {
            this.finishExit(this.exiting[g]);
            this.exiting.splice(g, 1);
          }
        }
      }
      if ((this.words.length > 0 || this.lineEl) && this.lineEl !== nextLineEl) {
        this.exiting.push({
          words: this.words,
          t0: now,
          lineEl: this.lineEl,
          lineY: this.lineY,
          lineS: this.lineS,
          releaseMs: this.params.releaseMs * (this.line?.trailing ? 1.8 : 1),
          stagger: this.params.releaseStagger * (this.line?.trailing ? 1.6 : 1),
        });
        // Never let a burst of fast lines pile up unbounded exit work.
        if (this.exiting.length > 3) this.finishExit(this.exiting.shift()!);
      } else if (this.lineEl && this.lineEl === nextLineEl) {
        for (const word of this.words) this.resetWord(word);
        this.lineEl.style.transform = '';
        this.lineEl.style.removeProperty('--mis');
      }
    }
    this.words = [];
    this.lineEl = null;
    this.line = expr;
    this.lineY = 0;
    this.lineS = 1;
    this.lineTf = '';
    this.lineMis = -1;
    if (!row || !timed || !expr || !nextLineEl) return;

    const lineEl = nextLineEl;
    this.lineEl = lineEl;
    this.lineT0 = rebuild ? now - 10000 : now;
    this.dir = expr.repeat % 2 === 1 ? -1 : 1;

    const wordEls = lineEl.querySelectorAll<HTMLElement>('.lyr-w');
    const syllables = timed.groups.flatMap((g) => g.syllables);
    const lock = this.params.animate && this.params.axis > 0 && this.axes !== null && lineEl.dataset.axes === '1';

    // Read every width / position first, then write (one layout pass, no thrash).
    const widths: string[] = [];
    const rows: number[] = [];
    for (let i = 0; i < wordEls.length; i++) {
      widths.push(getComputedStyle(wordEls[i]).width);
      rows.push(Math.round(wordEls[i].offsetTop / 6));
    }
    this.growth = lock && this.axes ? measureAxisGrowth(this.family, this.restWeight, this.axes) : { perWght: 0, perWdth: 0 };

    const n = Math.min(wordEls.length, syllables.length);
    for (let i = 0; i < n; i++) {
      const w = wordEls[i];
      const lit = w.querySelector<HTMLElement>('.lyr-lit');
      if (!lit) continue;
      const syl = syllables[i];
      const we = expr.words[i];
      if (lock) {
        w.style.width = widths[i];
        w.dataset.lock = '1';
      }
      this.words.push({
        w,
        lit,
        startMs: syl.startMs,
        endMs: Math.max(syl.endMs, syl.startMs + 1),
        durMs: Math.max(1, syl.endMs - syl.startMs),
        cue: we?.cue ?? 0,
        hold: we?.hold ?? 0,
        quick: we?.quick ?? false,
        order: we?.order ?? i,
        sign: i % 2 === 0 ? 1 : -1,
        widthPx: parseFloat(widths[i]) || 0,
        row: rows[i],
        p: -1,
        state: '',
        locked: lock,
        y: 0,
        x: 0,
        s: 1,
        r: 0,
        wg: 0,
        wd: 0,
        soft: 0,
        wonk: 0,
        gl: 0,
        grow: 0,
        tf: '',
        fvs: '',
        glW: -1,
        growW: -1,
      });
    }
  }

  frame(t: number, now: number, playing: boolean): void {
    const dt = this.lastNow < 0 ? 16.7 : clamp(now - this.lastNow, 0, 100);
    this.lastNow = now;
    const P = this.params;

    const wantsAudio = P.animate && (P.audio > 0 || this.textStyle === 'riso' || this.textStyle === 'glow');
    if (wantsAudio) this.sampleAudio(dt, now, playing);

    const words = this.words;
    const line = this.line;
    const I = line ? line.intensity : 1;
    const n = words.length;

    for (let i = 0; i < n; i++) {
      const word = words[i];
      const p = clamp01((t - word.startMs) / word.durMs);

      // 1. The sweep: clip the lit layer to the sung fraction of the word
      if (p !== word.p && !(Math.abs(p - word.p) < 0.002 && p > 0 && p < 1)) {
        word.p = p;
        word.lit.style.clipPath =
          p <= 0
            ? CLIP_HIDDEN
            : p >= 1
              ? CLIP_FULL
              : `inset(-0.5em ${((1 - p) * 100).toFixed(2)}% -0.5em -0.5em)`;
        const state = p <= 0 ? 'idle' : p >= 1 ? 'sung' : 'singing';
        if (state !== word.state) {
          word.state = state;
          word.w.dataset.state = state;
        }
      }

      if (!P.animate) continue;

      // 2. Envelopes
      const since = t - word.startMs;
      const after = t - word.endMs;
      const singing = since > 0 && after < 0;
      const emphatic = word.cue === CUE_PUNCH || word.cue === CUE_SHOUT;
      const atk = since <= 0 ? 0 : 1 - Math.exp(-since / (word.quick ? 38 : 95));
      const pop = impulse(since, word.quick ? 70 : emphatic ? 110 : 130);
      let sus = 0;
      if (word.hold > 0 && since > 0) {
        sus =
          after < 0
            ? word.hold * smoothstep(since / Math.max(260, word.durMs * 0.65))
            : word.hold * Math.exp(-after / (word.cue === CUE_TRAIL ? 700 : 340));
      }
      // Anticipation: a word dips a hair just before it is sung
      const pre = since > -150 && since <= 0 ? Math.sin((Math.PI * (since + 150)) / 150) : 0;
      // Entrance ripple across the line as it lands (direction flips on repeats)
      const rOrder = this.dir > 0 ? word.order : n - 1 - word.order;
      const rk = (now - this.lineT0 - rOrder * P.rippleStagger) / P.rippleMs;
      const rip = rk <= 0 || rk >= 1 ? 0 : Math.sin(Math.PI * rk) * (1 - rk * 0.4);
      const audioMul = 1 + P.audio * (this.energy - 0.45) * 0.9;

      // 3. Compose
      let y = -P.lift * atk * Math.sqrt(I) - rip * P.ripple * I - sus * P.lift * 0.7 + pre * P.lift * 0.22;
      let s = 1 + P.swell * sus * audioMul + P.attackPop * pop * I;
      let r = 0;
      let x = 0;
      if (emphatic) {
        s += P.punch * pop * I;
        y += P.lift * 0.5 * pop;
      }
      if (word.cue === CUE_LILT) {
        r -= P.tilt * 0.5 * atk;
        y -= P.lift * 0.5 * atk;
      }
      if (word.cue === CUE_TRAIL && after > 0) {
        x += (P.lift * 1.6 + 2) * I * (1 - Math.exp(-after / 650));
        s -= 0.02 * (1 - Math.exp(-after / 650));
      }
      if (P.id === 'kinetic') {
        r += word.sign * this.dir * P.tilt * 0.55 * rip;
        if (emphatic) r += word.sign * P.tilt * pop;
        s += 0.06 * rip;
      }
      word.y = y;
      word.x = x;
      word.s = s;
      word.r = r;

      // Variable-font morph: weight blooms as words are sung, held notes widen and
      // soften, punches go heavy (Fraunces adds its wonky alternates).
      if (word.locked) {
        const A = P.axis;
        const singEnv = singing ? atk : after >= 0 ? 0.3 + 0.7 * Math.exp(-after / 280) : 0;
        word.wg = A * (90 * singEnv + 170 * sus + (emphatic ? 260 : 60) * pop + (word.cue === CUE_SHOUT ? 120 : 0));
        word.wd = A * (11 * sus - (word.quick ? 6 * pop : 0) - (emphatic ? 5 * pop : 0));
        word.soft = A * 100 * sus;
        word.wonk = emphatic ? 1 : 0;
      }

      if (this.textStyle === 'glow') {
        word.gl = singing
          ? 0.6 + 0.4 * sus + 0.3 * P.audio * this.energy + 0.35 * pop + 0.35 * this.kickEnv
          : after >= 0
            ? 0.16 + 0.6 * Math.exp(-after / (word.cue === CUE_TRAIL ? 1000 : 480))
            : 0;
      }

    }

    // 4. Growing words push their neighbours aside (transform only, per visual line),
    // so swells and weight blooms never collide and the line never reflows.
    if (P.animate) {
      const G = this.growth;
      let cum = 0;
      let row = -1;
      for (let i = 0; i < n; i++) {
        const word = words[i];
        if (word.row !== row) {
          row = word.row;
          cum = 0;
        }
        const axisGrowth = word.locked ? word.wg * G.perWght + word.wd * G.perWdth : 0;
        const side = Math.max(-1, (((1 + axisGrowth) * word.s - 1) * word.widthPx) / 2);
        word.grow = Math.max(0, (axisGrowth * word.widthPx) / 2);
        word.x += cum + side;
        cum += 2 * side;
        this.writeWord(word, 1);
      }
    }

    // 5. Line-level: kick bump, punchy entrance, riso misregistration
    const lineEl = this.lineEl;
    if (lineEl && P.animate) {
      const lineSince = now - this.lineT0;
      const entry = line && (line.punchy || line.afterSilence) ? impulse(lineSince, 150) * P.punch * 0.3 : 0;
      this.lineY = -this.kickEnv * P.kick * I;
      this.lineS = 1 + this.kickEnv * P.kick * 0.0035 * I + entry;
      this.writeLine(lineEl, this.lineY, this.lineS);
      if (this.textStyle === 'riso') {
        const mis = 1 + this.kickEnv * 2.4 * Math.max(0.35, P.audio) + (P.id === 'kinetic' ? 0.4 * rippleLine(lineSince) : 0);
        if (Math.abs(mis - this.lineMis) > 0.03) {
          this.lineMis = mis;
          lineEl.style.setProperty('--mis', mis.toFixed(2));
        }
      }
    }

    // 6. Outgoing lines exhale back to rest, staggered
    if (this.exiting.length > 0) this.stepExits(now);
  }

  dispose(): void {
    this.resetAll();
    this.lastNow = -1;
  }

  /* ------------------------------------------------------------------ */

  private sampleAudio(dt: number, now: number, playing: boolean): void {
    const f = audioStreamBridge.sampleFrame(dt / 1000);
    const e = f[4];
    this.energy += (e - this.energy) * Math.min(1, dt / 90);
    const k = Math.max(f[17], f[16] * 0.8);
    const rise = k - this.kickAvg;
    this.kickAvg += (k - this.kickAvg) * Math.min(1, dt / 220);
    if (playing && rise > 0.14 && k > 0.28 && now - this.lastKickAt > 150) {
      this.kickEnv = Math.max(this.kickEnv, Math.min(1, rise * 2.4));
      this.lastKickAt = now;
    }
    this.kickEnv *= Math.exp(-dt / 150);
  }

  private writeWord(word: WordRT, k: number): void {
    const y = word.y * k;
    const x = word.x * k;
    const s = 1 + (word.s - 1) * k;
    const r = word.r * k;
    const tf =
      Math.abs(y) < 0.05 && Math.abs(x) < 0.05 && Math.abs(s - 1) < 0.0005 && Math.abs(r) < 0.02
        ? ''
        : `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${s.toFixed(4)}) rotate(${r.toFixed(2)}deg)`;
    if (tf !== word.tf) {
      word.tf = tf;
      word.w.style.transform = tf;
    }

    if (word.locked && this.axes) {
      const ax = this.axes;
      let fvs = '';
      if (ax.wght) {
        // Quantized: every distinct axis value is a new font instance to shape, so
        // coarse steps keep the browser on cached instances (invisible at 60fps).
        const wg = clamp(this.restWeight + Math.round((word.wg * k) / AXIS_STEP_WGHT) * AXIS_STEP_WGHT, ax.wght[0], ax.wght[1]);
        if (wg !== this.restWeight) fvs += `"wght" ${wg}`;
      }
      if (ax.wdth) {
        const wd = clamp(100 + Math.round((word.wd * k) / AXIS_STEP_WDTH) * AXIS_STEP_WDTH, ax.wdth[0], ax.wdth[1]);
        if (wd !== 100) fvs += `${fvs ? ', ' : ''}"wdth" ${wd}`;
      }
      if (ax.SOFT) {
        const soft = Math.round((word.soft * k) / AXIS_STEP_SOFT) * AXIS_STEP_SOFT;
        if (soft > 0) fvs += `${fvs ? ', ' : ''}"SOFT" ${soft}`;
      }
      if (ax.WONK && word.wonk * k > 0.5) fvs += `${fvs ? ', ' : ''}"WONK" 1`;
      if (fvs && ax.wght && !fvs.includes('"wght"')) fvs = `"wght" ${this.restWeight}, ${fvs}`;
      if (fvs !== word.fvs) {
        word.fvs = fvs;
        word.w.style.fontVariationSettings = fvs;
      }
    }

    if (this.textStyle === 'plate' && word.locked) {
      const grow = Math.round(word.grow * k * 4) / 4;
      if (grow !== word.growW) {
        word.growW = grow;
        word.w.style.setProperty('--grow', `${grow}px`);
      }
    }

    if (this.textStyle === 'glow') {
      const gl = Math.round(word.gl * k * 12) / 12;
      if (gl !== word.glW) {
        word.glW = gl;
        word.w.style.setProperty('--gl', String(gl));
      }
    }
  }

  private writeLine(el: HTMLElement, y: number, s: number): void {
    const tf =
      Math.abs(y) < 0.05 && Math.abs(s - 1) < 0.0005
        ? ''
        : `translate3d(0, ${y.toFixed(2)}px, 0) scale(${s.toFixed(4)})`;
    if (tf !== this.lineTf) {
      this.lineTf = tf;
      el.style.transform = tf;
    }
  }

  private stepExits(now: number): void {
    for (let g = this.exiting.length - 1; g >= 0; g--) {
      const group = this.exiting[g];
      const elapsed = now - group.t0;
      let done = true;
      for (const word of group.words) {
        const k = clamp01((elapsed - word.order * group.stagger) / group.releaseMs);
        if (k < 1) done = false;
        const keep = (1 - k) * (1 - k) * (1 - k);
        this.writeWord(word, keep);
      }
      if (group.lineEl) {
        const lk = clamp01(elapsed / 260);
        const keep = 1 - lk;
        group.lineEl.style.transform =
          keep > 0.001
            ? `translate3d(0, ${(group.lineY * keep).toFixed(2)}px, 0) scale(${(1 + (group.lineS - 1) * keep).toFixed(4)})`
            : '';
      }
      if (done) {
        this.finishExit(group);
        this.exiting.splice(g, 1);
      }
    }
  }

  private finishExit(group: ExitGroup): void {
    for (const word of group.words) this.resetWord(word);
    if (group.lineEl) {
      group.lineEl.style.transform = '';
      group.lineEl.style.removeProperty('--mis');
    }
  }

  private resetWord(word: WordRT): void {
    word.w.style.transform = '';
    word.w.style.fontVariationSettings = '';
    word.w.style.removeProperty('--gl');
    word.w.style.removeProperty('--grow');
    // Reset clipPath & state so backward seeks never flash stale CLIP_FULL for a frame
    word.lit.style.clipPath = CLIP_HIDDEN;
    delete word.w.dataset.state;
    if (word.locked) {
      word.w.style.width = '';
      delete word.w.dataset.lock;
    }
    word.p = -1;
    word.state = '';
    word.tf = '';
    word.fvs = '';
    word.glW = -1;
    word.growW = -1;
  }

  private resetAll(): void {
    for (const group of this.exiting) this.finishExit(group);
    this.exiting = [];
    for (const word of this.words) this.resetWord(word);
    this.words = [];
    if (this.lineEl) {
      this.lineEl.style.transform = '';
      this.lineEl.style.removeProperty('--mis');
    }
    this.lineEl = null;
  }
}

/** Short decaying wobble used to shake the riso plates when a Kinetic line lands. */
function rippleLine(since: number): number {
  if (since <= 0 || since > 700) return 0;
  return Math.sin(since / 38) * Math.exp(-since / 220);
}

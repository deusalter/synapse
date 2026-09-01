import type { LyricLine } from '../../../types/synapse';
import type { TimedLine } from '../lyricTimeline';
import type { LyricMotionPreset } from './lyricsPrefs';

/* ============================================================================
   LYRIC EXPRESSION
   Reads emotion out of the lyric itself, once per document: how long each word
   is held, how fast the line moves, its punctuation, capitals and repetition.
   The motion engine turns these cues into per-word motion every frame.
   ============================================================================ */

export const CUE_NONE = 0;
/** Ends in "!" — fast overshoot, weight spike. */
export const CUE_PUNCH = 1;
/** Ends in "..." / "…" / "—" — sung word drifts on and lets go slowly. */
export const CUE_TRAIL = 2;
/** Ends in "?" — rising, tilting intonation. */
export const CUE_LILT = 3;
/** ALL CAPS — heavier, bigger, harder hit. */
export const CUE_SHOUT = 4;

export interface WordExpr {
  cue: number;
  /** 0..1 how sustained the note is (held notes swell, widen and bloom). */
  hold: number;
  /** Short, clipped syllable: snaps in instead of easing. */
  quick: boolean;
  /** Position of the word in the line, for staggered choreography. */
  order: number;
}

export interface LineExpr {
  words: WordExpr[];
  /** Overall emotional amplitude multiplier (~0.5 whisper .. ~1.6 shout). */
  intensity: number;
  /** How many times this exact line has already been sung (0 for the first time). */
  repeat: number;
  /** Line ends trailing off ("...") — slow, soft exit. */
  trailing: boolean;
  /** Line is exclamatory or shouted — punchy entrance. */
  punchy: boolean;
  /** Words per second; fast lines snap, slow lines breathe. */
  tempo: number;
  /** First line after a long instrumental gap lands harder. */
  afterSilence: boolean;
}

const TRAIL_RE = /(\.\.\.|…|—|–|-)["'”’)\]]*$/;
const PUNCH_RE = /!+["'”’)\]]*$/;
const LILT_RE = /\?+["'”’)\]]*$/;
const LETTERS_RE = /\p{L}/gu;

function isShout(text: string): boolean {
  const letters = text.match(LETTERS_RE);
  if (!letters || letters.length < 2) return false;
  const joined = letters.join('');
  return joined === joined.toUpperCase() && joined !== joined.toLowerCase();
}

function normalizeLine(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function smooth01(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export function analyzeLyrics(lines: LyricLine[], timeline: TimedLine[]): LineExpr[] {
  const seen = new Map<string, number>();
  return timeline.map((timed, li) => {
    const line = lines[li];
    const syllables = timed.groups.flatMap((g) => g.syllables);
    const durations = syllables.map((s) => Math.max(1, s.endMs - s.startMs));
    const med = median(durations) || 1;
    const vocalSpan = Math.max(1, timed.vocalEndMs - line.startMs);
    const tempo = (timed.groups.length / vocalSpan) * 1000;

    const lineText = line.text.trim();
    const lineShout = isShout(lineText) && lineText.replace(/\s/g, '').length > 3;
    const trailing = TRAIL_RE.test(lineText);
    const punchy = PUNCH_RE.test(lineText) || lineShout;
    const whisper = Boolean(line.isBackground) || /^\(.*\)$/.test(lineText);

    const key = normalizeLine(lineText);
    const repeat = key ? (seen.get(key) ?? 0) : 0;
    if (key) seen.set(key, repeat + 1);

    const prev = lines[li - 1];
    const prevEnd = prev ? (timeline[li - 1]?.vocalEndMs ?? prev.endMs) : 0;
    const afterSilence = line.startMs - prevEnd > 4000;

    // Slow ballad lines breathe even when no single word is held long.
    const slowBonus = tempo < 1.6 ? 0.22 * smooth01(1.6, 0.8, tempo) : 0;

    const words: WordExpr[] = [];
    let order = 0;
    for (const group of timed.groups) {
      const groupText = group.syllables.map((s) => s.text).join('');
      const groupShout = lineShout || isShout(groupText);
      group.syllables.forEach((syl, si) => {
        const dur = Math.max(1, syl.endMs - syl.startMs);
        const last = si === group.syllables.length - 1;
        let cue = CUE_NONE;
        if (last && PUNCH_RE.test(groupText)) cue = CUE_PUNCH;
        else if (last && LILT_RE.test(groupText)) cue = CUE_LILT;
        else if (last && TRAIL_RE.test(groupText)) cue = CUE_TRAIL;
        else if (groupShout) cue = CUE_SHOUT;
        // Held relative to the song's own phrasing as well as in absolute time.
        const absolute = smooth01(520, 1700, dur);
        const relative = smooth01(1.3, 2.4, dur / med);
        const hold = Math.min(1, Math.max(absolute * 0.75, relative * absolute + absolute * 0.35) + slowBonus);
        words.push({
          cue,
          hold,
          quick: dur < 230 || (dur < med * 0.55 && dur < 420),
          order: order++,
        });
      });
    }

    let intensity = 1;
    if (punchy) intensity *= 1.3;
    if (lineShout) intensity *= 1.15;
    if (trailing) intensity *= 0.82;
    if (whisper) intensity *= 0.55;
    if (tempo > 3.4) intensity *= 0.85;
    intensity *= 1 + 0.1 * Math.min(3, repeat);

    return {
      words,
      intensity: Math.max(0.45, Math.min(1.7, intensity)),
      repeat,
      trailing,
      punchy,
      tempo,
      afterSilence,
    };
  });
}

/* ============================================================================
   MOTION PRESETS
   ============================================================================ */

export interface MotionParams {
  id: LyricMotionPreset;
  /** Master switch for per-word motion (false = highlight only). */
  animate: boolean;
  /** px a word rises when sung and rests at while its line is active. */
  lift: number;
  /** Extra scale at the peak of a fully held note. */
  swell: number;
  /** Overshoot scale for "!" / shouted words. */
  punch: number;
  /** Overshoot applied to every word's attack (Kinetic snaps everything). */
  attackPop: number;
  /** px amplitude of the entrance ripple that runs across a line as it lands. */
  ripple: number;
  rippleStagger: number;
  rippleMs: number;
  /** deg of tilt for "?" words and Kinetic alternation. */
  tilt: number;
  /** 0..1 coupling to live audio energy. */
  audio: number;
  /** px the active line bumps on a detected kick. */
  kick: number;
  /** 0..1.4 how far variable-font axes morph. */
  axis: number;
  /** Release of the outgoing line. */
  releaseMs: number;
  releaseStagger: number;
  /** Row-level: active line scale and nudge. */
  activeScale: number;
  activeShift: number;
  rowEase: string;
  rowMs: number;
  /** Scroll follow choreography. */
  scrollMs: number;
  scrollStep: number;
  scrollEase: string;
  scrollInstant: boolean;
}

const EASE_OUT_EXPO = 'cubic-bezier(0.16, 1, 0.3, 1)';
const EASE_OUT_SINE = 'cubic-bezier(0.37, 0, 0.63, 1)';
const EASE_SPRING = 'cubic-bezier(0.34, 1.36, 0.5, 1)';

export const MOTION_PRESETS: Record<LyricMotionPreset, MotionParams> = {
  still: {
    id: 'still',
    animate: false,
    lift: 0,
    swell: 0,
    punch: 0,
    attackPop: 0,
    ripple: 0,
    rippleStagger: 0,
    rippleMs: 1,
    tilt: 0,
    audio: 0,
    kick: 0,
    axis: 0,
    releaseMs: 1,
    releaseStagger: 0,
    activeScale: 1,
    activeShift: 0,
    rowEase: 'linear',
    rowMs: 0,
    scrollMs: 0,
    scrollStep: 0,
    scrollEase: 'linear',
    scrollInstant: true,
  },
  calm: {
    id: 'calm',
    animate: true,
    lift: 1.6,
    swell: 0.035,
    punch: 0.05,
    attackPop: 0,
    ripple: 0,
    rippleStagger: 0,
    rippleMs: 1,
    tilt: 0,
    audio: 0.25,
    kick: 0,
    axis: 0.5,
    releaseMs: 1100,
    releaseStagger: 40,
    activeScale: 1.025,
    activeShift: 4,
    rowEase: EASE_OUT_SINE,
    rowMs: 900,
    scrollMs: 1050,
    scrollStep: 30,
    scrollEase: EASE_OUT_SINE,
    scrollInstant: false,
  },
  expressive: {
    id: 'expressive',
    animate: true,
    lift: 3,
    swell: 0.09,
    punch: 0.16,
    attackPop: 0.018,
    ripple: 5,
    rippleStagger: 30,
    rippleMs: 560,
    tilt: 2,
    audio: 0.7,
    kick: 2.2,
    axis: 1,
    releaseMs: 640,
    releaseStagger: 26,
    activeScale: 1.045,
    activeShift: 6,
    rowEase: EASE_OUT_EXPO,
    rowMs: 640,
    scrollMs: 780,
    scrollStep: 38,
    scrollEase: EASE_OUT_EXPO,
    scrollInstant: false,
  },
  kinetic: {
    id: 'kinetic',
    animate: true,
    lift: 5,
    swell: 0.17,
    punch: 0.3,
    attackPop: 0.07,
    ripple: 13,
    rippleStagger: 24,
    rippleMs: 620,
    tilt: 4.5,
    audio: 1,
    kick: 5,
    axis: 1.35,
    releaseMs: 420,
    releaseStagger: 18,
    activeScale: 1.085,
    activeShift: 8,
    rowEase: EASE_SPRING,
    rowMs: 520,
    scrollMs: 600,
    scrollStep: 24,
    scrollEase: EASE_SPRING,
    scrollInstant: false,
  },
};

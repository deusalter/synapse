import type { LyricLine } from '../../types/synapse';

/* ============================================================================
   WORD TIMELINE
   Every synced line is rendered word-by-word. Real word timing (YRC / Enhanced
   LRC / TTML, or NetEase timing aligned onto LRCLIB in the backend) is used when
   present; otherwise per-word timing is estimated from the line window using a
   syllable-weighted model so line-synced lyrics still sweep word by word.
   ============================================================================ */

export interface TimedSyllable {
  text: string;
  startMs: number;
  endMs: number;
  /** Held notes (≥ 1s) get a gentle swell + glow. */
  long: boolean;
}

export interface TimedGroup {
  /** Syllables rendered inside one unbreakable word box. */
  syllables: TimedSyllable[];
  spaceBefore: boolean;
}

export interface TimedLine {
  groups: TimedGroup[];
  /** When the vocal for this line is expected to finish (used for interlude detection). */
  vocalEndMs: number;
  realWords: boolean;
}

/** Kana + CJK ideographs: languages written without spaces, broken per character. */
const SPACELESS_CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿]/;
const HANGUL = /[가-힯]/;
const PUNCT_ONLY = /^[\p{P}\p{S}]+$/u;
const TRAILING_PAUSE = /[,;:.!?…—–]["'”’)\]]*$/;
const LONG_NOTE_MS = 1000;

function estimateSyllables(word: string): number {
  const core = word.replace(/[^\p{L}\p{N}']/gu, '');
  if (!core) return 0.4;
  if (/^\p{N}+$/u.test(core)) return Math.max(1, core.length * 0.8);
  const lower = core.toLowerCase();
  if (/^[a-zÀ-ɏ']+$/.test(lower)) {
    const vowelGroups = lower.match(/[aeiouyà-öø-ÿ]+/g)?.length ?? 0;
    const silentE = vowelGroups > 1 && /[^aeiouy]e$/.test(lower) ? 1 : 0;
    return Math.max(1, vowelGroups - silentE);
  }
  return Math.max(1, core.length / 2.6);
}

interface SynthUnit {
  text: string;
  weight: number;
  pauseAfter: number;
}

function synthesizeLine(line: LyricLine, windowEndMs: number): TimedLine {
  const tokens = line.text.trim().split(/\s+/).filter(Boolean);
  const unitGroups: { units: SynthUnit[]; spaceBefore: boolean }[] = [];

  tokens.forEach((token, ti) => {
    const spaceBefore = ti > 0;
    if (SPACELESS_CJK.test(token)) {
      // Japanese / Chinese: one box per character, punctuation rides on the previous char
      let first = true;
      for (const ch of Array.from(token)) {
        const lastGroup = unitGroups[unitGroups.length - 1];
        if (PUNCT_ONLY.test(ch) && lastGroup && !first) {
          const lastUnit = lastGroup.units[lastGroup.units.length - 1];
          lastUnit.text += ch;
          lastUnit.pauseAfter += 0.5;
          continue;
        }
        unitGroups.push({
          spaceBefore: first && spaceBefore,
          units: [{ text: ch, weight: PUNCT_ONLY.test(ch) ? 0.2 : 1, pauseAfter: 0 }],
        });
        first = false;
      }
      return;
    }
    if (HANGUL.test(token)) {
      // Korean: spaces separate words, so keep the word unbreakable but sweep per syllable block
      const units: SynthUnit[] = [];
      for (const ch of Array.from(token)) {
        if (!HANGUL.test(ch) && units.length > 0) {
          units[units.length - 1].text += ch;
          if (PUNCT_ONLY.test(ch)) units[units.length - 1].pauseAfter += 0.5;
          continue;
        }
        units.push({ text: ch, weight: HANGUL.test(ch) ? 1 : 0.3, pauseAfter: 0 });
      }
      unitGroups.push({ spaceBefore, units });
      return;
    }
    unitGroups.push({
      spaceBefore,
      units: [
        {
          text: token,
          weight: estimateSyllables(token),
          pauseAfter: TRAILING_PAUSE.test(token) ? 0.7 : 0,
        },
      ],
    });
  });

  const allUnits = unitGroups.flatMap((g) => g.units);
  if (allUnits.length === 0) {
    return { groups: [], vocalEndMs: line.startMs, realWords: false };
  }

  // Estimate how long the line takes to sing, then blend toward the available window:
  // fast lines followed by a pause finish early, slow ballad lines stretch to fill.
  const windowMs = Math.max(300, windowEndMs - line.startMs);
  const usable = windowMs - Math.min(220, windowMs * 0.08);
  const sylTotal = allUnits.reduce((acc, u) => acc + u.weight, 0);
  const estimate = sylTotal * 290 + 260;
  let spanMs = estimate >= usable ? usable : estimate + (usable - estimate) * 0.45;
  spanMs = Math.min(spanMs, estimate * 2.2, usable);
  spanMs = Math.max(spanMs, Math.min(usable, 420));

  const ARTICULATION = 0.3;
  let totalWeight = 0;
  allUnits.forEach((u, i) => {
    totalWeight += u.weight + ARTICULATION;
    if (i < allUnits.length - 1) totalWeight += u.pauseAfter;
  });
  const msPerWeight = spanMs / Math.max(0.001, totalWeight);

  let cursor = line.startMs;
  let unitIdx = 0;
  const groups: TimedGroup[] = unitGroups.map((g) => ({
    spaceBefore: g.spaceBefore,
    syllables: g.units.map((u) => {
      const startMs = cursor;
      const endMs = startMs + (u.weight + ARTICULATION) * msPerWeight;
      cursor = endMs + (unitIdx < allUnits.length - 1 ? u.pauseAfter * msPerWeight : 0);
      unitIdx += 1;
      return {
        text: u.text,
        startMs,
        endMs,
        long: endMs - startMs >= LONG_NOTE_MS && !SPACELESS_CJK.test(u.text),
      };
    }),
  }));

  return { groups, vocalEndMs: line.startMs + spanMs, realWords: false };
}

function timelineFromSyllables(line: LyricLine): TimedLine {
  const syllables = (line.syllables ?? []).filter((s) => s.text.length > 0);
  const groups: TimedGroup[] = [];
  let pendingSpace = false;
  let prevWasSpacelessCjk = false;

  for (const syl of syllables) {
    const leadingWs = /^\s/.test(syl.text);
    const trailingWs = /\s$/.test(syl.text);
    const text = syl.text.trim();
    if (!text) {
      pendingSpace = groups.length > 0;
      continue;
    }
    const isSpaceless = SPACELESS_CJK.test(text);
    const boundary = leadingWs || pendingSpace;
    const startMs = syl.startMs;
    const endMs = Math.max(syl.endMs, syl.startMs + 60);
    const timed: TimedSyllable = {
      text,
      startMs,
      endMs,
      long: endMs - startMs >= LONG_NOTE_MS && !isSpaceless,
    };

    const current = groups[groups.length - 1];
    if (!current || boundary || isSpaceless || prevWasSpacelessCjk) {
      groups.push({ syllables: [timed], spaceBefore: groups.length > 0 && boundary });
    } else {
      current.syllables.push(timed);
    }
    pendingSpace = trailingWs;
    prevWasSpacelessCjk = isSpaceless;
  }

  const vocalEndMs = syllables.reduce((acc, s) => Math.max(acc, s.endMs), line.startMs);
  return { groups, vocalEndMs, realWords: true };
}

export function buildTimeline(lines: LyricLine[]): TimedLine[] {
  return lines.map((line, idx) => {
    if (line.syllables && line.syllables.some((s) => s.text.trim().length > 0)) {
      return timelineFromSyllables(line);
    }
    const next = lines[idx + 1];
    let windowEnd =
      next && next.startMs > line.startMs
        ? next.startMs
        : line.endMs > line.startMs
          ? line.endMs
          : line.startMs + 5000;
    // Providers with true per-line durations (YRC, TTML) end before the next line starts
    if (line.endMs > line.startMs && line.endMs < windowEnd) windowEnd = line.endMs;
    return synthesizeLine(line, windowEnd);
  });
}

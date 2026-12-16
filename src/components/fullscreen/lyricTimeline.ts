import type { LyricLine } from '../../types/synapse';

/* ============================================================================
   WORD TIMELINE
   Every synced line is rendered word-by-word. Real word timing (YRC / Enhanced
   LRC / TTML, or NetEase timing aligned onto LRCLIB in the backend) is used when
   present; otherwise per-word timing is estimated from the song's own observed
   singing rate + linguistic/musical prosody (syllable count, content vs. function
   word stress, phrase-final lengthening, punctuation pauses, and CJK mora rules).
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
const SMALL_KANA = /^[ゃゅょぁぃぅぇぉャュョァィゥェォ]$/;
const SOKUON = /^[っッ]$/;
const CHOONPU = /^ー$/;
const PUNCT_ONLY = /^[\p{P}\p{S}]+$/u;
const TRAILING_PAUSE = /[,;:.!?…—–]["'”’)\]]*$/;
const MID_DASH = /^[—–-]+$/;
const LONG_NOTE_MS = 1000;

/** Unstressed English function words are sung ~30% faster than stressed content words. */
const EN_FUNCTION_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from',
  'and', 'or', 'but', 'is', 'am', 'are', 'was', 'were', 'be', 'been', 'it', 'its',
  'as', 'into', 'like', 'that', 'this', 'my', 'your', 'our', 'we', 'i', 'me', 'us',
  'he', 'she', 'his', 'her', 'they', 'them', 'you', 'do', 'did', 'will', 'of',
]);

/** Improved phonetic syllable estimator for Latin-script words (handles -le, -ed, hiatus, -ire/-our). */
function estimateSyllables(word: string): number {
  const core = word.replace(/[^\p{L}\p{N}']/gu, '');
  if (!core) return 0.25;
  if (/^\p{N}+$/u.test(core)) return Math.max(1, core.length * 0.8);
  const lower = core.toLowerCase();
  if (/^[a-zÀ-ɏ']+$/.test(lower)) {
    const plain = lower.replace(/'/g, '');
    const vowelGroups = plain.match(/[aeiouyà-öø-ÿ]+/g)?.length ?? 0;
    let syl = vowelGroups;
    // Silent final 'e' (unless syllabic '-le' after consonant: little, people, middle, settle)
    if (syl > 1 && /[^aeiouy]e$/.test(plain) && !/[^aeiouyl]le$/.test(plain)) {
      syl -= 1;
    }
    // Silent '-es' / '-ed' except after t/d or sibilants
    if (syl > 1 && /[^td]ed$/.test(plain) && plain.length > 4) {
      syl -= 1;
    }
    // Hiatus vowel pairs that split into 2 syllables: radio, stereo, quiet, create, poem, amplifier
    const hiatusMatches = plain.match(/(ia|io|eo|ua|iu|iet|ier|eate|oet|ire$|our$)/g);
    if (hiatusMatches) {
      syl += hiatusMatches.length;
    }
    // Common "-ery" / "-every" 3-syl syncopation & "-y" ending
    if (plain.startsWith('every') && syl < 3) {
      syl = 3;
    }
    return Math.max(1, syl);
  }
  return Math.max(1, core.length / 2.6);
}

interface SynthUnit {
  text: string;
  weight: number;
  pauseAfter: number;
}

interface TokenizedLine {
  unitGroups: { units: SynthUnit[]; spaceBefore: boolean }[];
  allUnits: SynthUnit[];
  baseWeightSum: number;
}

function tokenizeForSynthesis(text: string): TokenizedLine {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const unitGroups: { units: SynthUnit[]; spaceBefore: boolean }[] = [];

  tokens.forEach((token, ti) => {
    const spaceBefore = ti > 0;
    if (SPACELESS_CJK.test(token)) {
      let first = true;
      for (const ch of Array.from(token)) {
        const lastGroup = unitGroups[unitGroups.length - 1];
        if (PUNCT_ONLY.test(ch) && !CHOONPU.test(ch) && lastGroup && !first) {
          const lastUnit = lastGroup.units[lastGroup.units.length - 1];
          lastUnit.text += ch;
          lastUnit.pauseAfter += 0.65;
          continue;
        }
        // Japanese moraic weights: small yōon glides fast, sokuon holds 0.7 mora, chōonpu holds 0.95 mora
        let w = 1.0;
        if (SMALL_KANA.test(ch)) w = 0.16;
        else if (SOKUON.test(ch)) w = 0.7;
        else if (CHOONPU.test(ch)) w = 0.95;
        else if (PUNCT_ONLY.test(ch)) w = 0.2;

        unitGroups.push({
          spaceBefore: first && spaceBefore,
          units: [{ text: ch, weight: w, pauseAfter: 0 }],
        });
        first = false;
      }
      return;
    }
    if (HANGUL.test(token)) {
      const units: SynthUnit[] = [];
      for (const ch of Array.from(token)) {
        if (!HANGUL.test(ch) && units.length > 0) {
          units[units.length - 1].text += ch;
          if (PUNCT_ONLY.test(ch)) units[units.length - 1].pauseAfter += 0.65;
          continue;
        }
        units.push({ text: ch, weight: HANGUL.test(ch) ? 1.0 : 0.25, pauseAfter: 0 });
      }
      unitGroups.push({ spaceBefore, units });
      return;
    }

    // Standalone em-dash / en-dash pause marker (e.g. "Stop — listen")
    if (MID_DASH.test(token)) {
      unitGroups.push({
        spaceBefore,
        units: [{ text: token, weight: 0.25, pauseAfter: 0.9 }],
      });
      return;
    }

    const cleanLower = token.toLowerCase().replace(/[^\p{L}']/gu, '');
    const stressMul = EN_FUNCTION_WORDS.has(cleanLower) ? 0.7 : 1.06;
    const isLastToken = ti === tokens.length - 1;
    const hasInternalPause = !isLastToken && TRAILING_PAUSE.test(token);
    const sylWeight = estimateSyllables(token) * stressMul * (hasInternalPause ? 1.18 : 1.0);

    unitGroups.push({
      spaceBefore,
      units: [
        {
          text: token,
          weight: sylWeight,
          pauseAfter: hasInternalPause ? 0.85 : 0,
        },
      ],
    });
  });

  const allUnits = unitGroups.flatMap((g) => g.units);
  let baseWeightSum = 0;
  for (let i = 0; i < allUnits.length; i++) {
    baseWeightSum += allUnits[i].weight;
    if (i < allUnits.length - 1) baseWeightSum += allUnits[i].pauseAfter;
  }
  return { unitGroups, allUnits, baseWeightSum };
}

function lineWindowEnd(lines: LyricLine[], idx: number): number {
  const line = lines[idx];
  const next = lines[idx + 1];
  let windowEnd =
    next && next.startMs > line.startMs
      ? next.startMs
      : line.endMs > line.startMs
        ? line.endMs
        : line.startMs + 5000;
  if (line.endMs > line.startMs && line.endMs < windowEnd) windowEnd = line.endMs;
  return windowEnd;
}

function finalHoldMultiplier(songMsPerUnit: number): number {
  if (songMsPerUnit <= 155) return 1.28;
  if (songMsPerUnit >= 420) return 2.1;
  return 1.28 + ((songMsPerUnit - 155) / (420 - 155)) * (2.1 - 1.28);
}

function lineEffectiveWeightSum(tok: TokenizedLine, finalHoldMul: number): number {
  const { allUnits } = tok;
  if (allUnits.length === 0) return 0;
  const lastIdx = allUnits.length - 1;
  let sum = 0;
  for (let i = 0; i < allUnits.length; i++) {
    sum += allUnits[i].weight * (i === lastIdx ? finalHoldMul : 1.0);
    if (i < lastIdx) sum += allUnits[i].pauseAfter;
  }
  return sum;
}

/**
 * Estimates this specific song's natural singing tempo (ms per weighted syllable/mora)
 * from all non-interlude line windows in the lyric sheet, replacing a hardcoded 290 ms/syl.
 * Uses a 2-pass fixed-point estimate so phrase-final lengthening and natural inter-line
 * breath gaps are modeled consistently with `synthesizeLine`.
 */
function estimateSongMsPerUnit(lines: LyricLine[], tokenized: TokenizedLine[]): number {
  const computePass = (holdMul: number): number => {
    const rates: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const tok = tokenized[i];
      if (tok.allUnits.length < 2 || tok.baseWeightSum < 1.5) continue;
      const winMs = lineWindowEnd(lines, i) - lines[i].startMs;
      if (winMs < 400 || winMs > 20_000) continue;
      // Natural breath + phrase separation scales with window length (shorter in dense rap,
      // wider in sparse ballads/shoegaze)
      const estGapMs = Math.min(winMs * 0.36, Math.max(280, winMs * 0.24));
      const estVocalMs = Math.max(winMs * 0.56, winMs - estGapMs);
      const effectiveUnits = lineEffectiveWeightSum(tok, holdMul);
      if (effectiveUnits <= 0.5) continue;
      const rate = estVocalMs / effectiveUnits;
      if (rate >= 75 && rate <= 850) {
        rates.push(rate);
      }
    }
    if (rates.length === 0) return 260;
    rates.sort((a, b) => a - b);
    // 30th percentile naturally filters out lines followed by long instrumental interludes
    const idx = Math.floor((rates.length - 1) * 0.30);
    return Math.min(540, Math.max(105, rates[idx]));
  };

  const pass1 = computePass(1.65);
  return computePass(finalHoldMultiplier(pass1));
}

function synthesizeLine(
  line: LyricLine,
  tok: TokenizedLine,
  windowEndMs: number,
  songMsPerUnit: number
): TimedLine {
  const { unitGroups, allUnits } = tok;
  if (allUnits.length === 0) {
    return { groups: [], vocalEndMs: line.startMs, realWords: false };
  }

  const finalHoldMul = finalHoldMultiplier(songMsPerUnit);
  const lastIdx = allUnits.length - 1;
  const effectiveWeights = allUnits.map((u, i) => u.weight * (i === lastIdx ? finalHoldMul : 1.0));

  let totalWeight = 0;
  for (let i = 0; i < allUnits.length; i++) {
    totalWeight += effectiveWeights[i];
    if (i < lastIdx) totalWeight += allUnits[i].pauseAfter;
  }

  const windowMs = Math.max(260, windowEndMs - line.startMs);
  const usable = windowMs - Math.min(200, windowMs * 0.06);
  const songEstimate = totalWeight * songMsPerUnit;

  // Preserve the song's natural tempo instead of stretching early words across inter-line silence.
  // Allow only a gentle elastic stretch (up to 4% of surplus) for held phrases.
  let spanMs: number;
  if (songEstimate >= usable) {
    spanMs = usable;
  } else {
    const surplus = usable - songEstimate;
    spanMs = Math.min(usable, songEstimate + Math.min(surplus * 0.04, songEstimate * 0.08));
  }
  spanMs = Math.max(spanMs, Math.min(usable, 360));

  const msPerWeight = spanMs / Math.max(0.001, totalWeight);

  let cursor = line.startMs;
  let unitIdx = 0;
  const groups: TimedGroup[] = unitGroups.map((g) => ({
    spaceBefore: g.spaceBefore,
    syllables: g.units.map((u) => {
      const startMs = cursor;
      const dur = effectiveWeights[unitIdx] * msPerWeight;
      const endMs = startMs + dur;
      cursor = endMs + (unitIdx < lastIdx ? u.pauseAfter * msPerWeight : 0);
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
  const tokenized = lines.map((l) => tokenizeForSynthesis(l.text));
  const songMsPerUnit = estimateSongMsPerUnit(lines, tokenized);

  return lines.map((line, idx) => {
    if (line.syllables && line.syllables.some((s) => s.text.trim().length > 0)) {
      return timelineFromSyllables(line);
    }
    const windowEnd = lineWindowEnd(lines, idx);
    return synthesizeLine(line, tokenized[idx], windowEnd, songMsPerUnit);
  });
}

import { useEffect, useMemo, useState } from 'react';
import type { LyricsDocument } from '../../../types/synapse';
import { bridge } from '../../../services/bridge';

/**
 * Translations in the listener's language.
 *
 * NetEase only provides Chinese translations. When the lyrics aren't already in the
 * listener's language and the bundled translation isn't either, the original lines
 * are machine-translated (cached per track) and swapped in. Until that arrives,
 * a foreign-language translation is hidden rather than flashed.
 */

const HAN = /[一-鿿]/;
const KANA = /[぀-ヿ]/;
const HANGUL = /[가-힯]/;
const LATIN = /[A-Za-zÀ-ɏ]/;

export function listenerLanguage(): string {
  const raw = (typeof navigator !== 'undefined' && navigator.language) || 'en';
  return raw.split(/[-_]/)[0]?.toLowerCase() || 'en';
}

/** Rough script guess: good enough to tell "already readable" from "needs translating". */
function scriptOf(text: string): 'han' | 'kana' | 'hangul' | 'latin' | 'other' {
  let han = 0, kana = 0, hangul = 0, latin = 0;
  for (const ch of text) {
    if (KANA.test(ch)) kana++;
    else if (HANGUL.test(ch)) hangul++;
    else if (HAN.test(ch)) han++;
    else if (LATIN.test(ch)) latin++;
  }
  const max = Math.max(han, kana, hangul, latin);
  if (max === 0) return 'other';
  if (kana > 0 && kana + han >= max) return 'kana';
  if (max === hangul) return 'hangul';
  if (max === han) return 'han';
  return 'latin';
}

function scriptMatchesLanguage(script: ReturnType<typeof scriptOf>, lang: string): boolean {
  switch (lang) {
    case 'zh':
      return script === 'han';
    case 'ja':
      return script === 'kana' || script === 'han';
    case 'ko':
      return script === 'hangul';
    default:
      // Latin-script languages (en, es, fr, de, …). Script alone can't tell Spanish from
      // English, so Latin lyrics are treated as readable and left untranslated.
      return script === 'latin';
  }
}

const cache = new Map<string, (string | null)[]>();

export function useTranslatedLyrics(lyrics: LyricsDocument | null, enabled: boolean): LyricsDocument | null {
  const target = listenerLanguage();
  const lines = lyrics?.lines ?? [];
  const sample = lines.slice(0, 12).map((l) => l.text).join(' ');
  const lyricScript = scriptOf(sample);
  const bundled = lines.map((l) => l.translation?.trim()).filter(Boolean).join(' ');
  const bundledReadable = bundled ? scriptMatchesLanguage(scriptOf(bundled), target) : false;
  const needsMachine =
    Boolean(lyrics) && lines.length > 0 && !scriptMatchesLanguage(lyricScript, target) && !bundledReadable;

  const key = lyrics ? `${lyrics.trackId}|${target}` : '';
  const [machine, setMachine] = useState<(string | null)[] | null>(() => cache.get(key) ?? null);

  useEffect(() => {
    if (!lyrics || !enabled || !needsMachine) return;
    const hit = cache.get(key);
    if (hit) {
      setMachine(hit);
      return;
    }
    setMachine(null);
    let cancelled = false;
    void bridge
      .translateLyrics(lyrics.trackId, lyrics.lines.map((l) => l.text), target)
      .then((res) => {
        cache.set(key, res.lines);
        if (!cancelled) setMachine(res.lines);
      })
      .catch(() => {
        // Leave translations hidden; the toggle simply shows nothing for this song.
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, needsMachine]);

  return useMemo(() => {
    if (!lyrics) return null;
    if (bundledReadable || !needsMachine) {
      // Bundled translation is readable (or lyrics already are): keep it, but drop
      // translations in a script the listener can't read (e.g. Chinese on Latin lyrics).
      if (bundledReadable || !bundled) return lyrics;
      return { ...lyrics, lines: lyrics.lines.map((l) => ({ ...l, translation: null })) };
    }
    const fromMachine = machine && machine.length === lyrics.lines.length ? machine : null;
    return {
      ...lyrics,
      lines: lyrics.lines.map((l, i) => ({ ...l, translation: fromMachine?.[i] ?? null })),
    };
  }, [lyrics, bundledReadable, needsMachine, bundled, machine]);
}

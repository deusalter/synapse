import type { LyricsDocument } from '../../../types/synapse';

const SOURCE_LABELS: Record<string, string> = {
  betterlyrics: 'Better Lyrics',
  unison: 'Unison',
  netease: 'NetEase',
  lrclib: 'LRCLIB',
  local: 'Local',
  none: 'Archive',
};

export function formatSourceName(source: string | null | undefined): string {
  if (!source) return 'Archive';
  return SOURCE_LABELS[source] ?? source;
}

export function formatSourceCaption(lyrics: Pick<LyricsDocument, 'source' | 'hasWordSync' | 'hasLineSync'>): string {
  const src = formatSourceName(lyrics.source);
  if (lyrics.hasWordSync) return `Word-Sync · ${src}`;
  if (lyrics.hasLineSync) return `Synced · ${src}`;
  return src;
}

export function isSafeAttributionUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

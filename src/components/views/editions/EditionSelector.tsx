import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, Star, Unlink, RotateCcw, Link2 } from 'lucide-react';
import type { AlbumSummary } from '../../../types/synapse';
import { ArtworkPlate } from '../../visual/ArtworkPlate';
import { providerLabel, providerTagClass } from '../_shared';
import {
  KIND_LABELS,
  VERDICT_LABELS,
  type EditionKind,
  type EditionInfo,
  type EvidenceVerdict,
} from './editionModel';
import type { EditionsState } from './useEditions';
import { editionPrefs } from './editionPrefs';
import { getRememberedAlbumSummary } from '../../../services/detailCache';
import './editions.css';

const KIND_ORDER: EditionKind[] = ['original', 'remaster', 'deluxe', 'legacy', 'local', 'clean', 'live', 'other'];

export interface EditionSelectorProps {
  current: AlbumSummary;
  editions: EditionsState;
  /** Show this edition now (the caller also persists it as preferred). */
  onSelect: (album: AlbumSummary) => void;
  defaultOpen?: boolean;
}

function editionLabel(e: EditionInfo): string {
  if (e.tags.length) return e.tags.join(' · ');
  return KIND_LABELS[e.kind];
}

function verdictClass(v: EvidenceVerdict | undefined): string {
  return `edition-verdict edition-verdict--${v ?? 'unknown'}`;
}

export const EditionSelector: React.FC<EditionSelectorProps> = ({ current, editions, onSelect, defaultOpen }) => {
  const { group, groupKey, evidence, discovering, requestEvidence } = editions;
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const prefKey = group?.key ?? groupKey;
  const preferredId = group?.preferred ? group.primary.album.id : null;
  const [splitOpen, setSplitOpen] = useState(false);

  useEffect(() => {
    if (open) requestEvidence();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, group?.editions.length]);

  const sections = useMemo(() => {
    if (!group) return [];
    return KIND_ORDER.map((kind) => ({
      kind,
      items: group.editions.filter((e) => e.kind === kind),
    })).filter((s) => s.items.length > 0);
  }, [group]);

  const splitIds = prefKey ? editionPrefs.getState().splits[prefKey.split('::split:')[0]] ?? [] : [];
  const count = group?.editions.length ?? 1;
  if (!group || (count < 2 && splitIds.length === 0)) {
    return discovering ? (
      <span className="edition-trigger edition-trigger--idle font-mono">Looking for other editions…</span>
    ) : null;
  }

  const currentInfo = group.editions.find((e) => e.album.id === current.id);
  const baseKey = (prefKey ?? '').split('::split:')[0];

  return (
    <div className={`edition-selector ${open ? 'is-open' : ''}`}>
      <button
        type="button"
        className="edition-trigger"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="edition-trigger__eyebrow font-mono">Edition</span>
        <span className="edition-trigger__value">{currentInfo ? editionLabel(currentInfo) : 'This edition'}</span>
        <span className="edition-trigger__meta font-mono">
          {count} {count === 1 ? 'edition' : 'editions'}
          {preferredId === current.id ? ' · your pick' : ''}
        </span>
        <ChevronDown size={14} className="edition-trigger__chev" />
      </button>

      {open && (
        <div className="edition-panel" role="listbox" aria-label={`Editions of ${group.baseTitle}`}>
          {sections.map((section) => (
            <div key={section.kind} className="edition-section">
              <div className="edition-section__title font-mono">{KIND_LABELS[section.kind]}</div>
              {section.items.map((e) => {
                const a = e.album;
                const isCurrent = a.id === current.id;
                const isPref = a.id === preferredId;
                const ev = isCurrent ? undefined : evidence[a.id];
                const suspect = ev?.verdict === 'mismatch';
                return (
                  <div
                    key={a.id}
                    role="option"
                    aria-selected={isCurrent}
                    tabIndex={0}
                    className={`edition-row ${isCurrent ? 'is-current' : ''} ${suspect ? 'is-suspect' : ''}`}
                    onClick={() => !isCurrent && onSelect(a)}
                    onKeyDown={(k) => {
                      if ((k.key === 'Enter' || k.key === ' ') && !isCurrent) {
                        k.preventDefault();
                        onSelect(a);
                      }
                    }}
                  >
                    <div className="edition-row__art">
                      <ArtworkPlate url={a.artworkUrl} alt={a.title} size={46} showRegistration={false} />
                    </div>
                    <div className="edition-row__main">
                      <div className="edition-row__title">
                        <span>{editionLabel(e)}</span>
                        {isPref && (
                          <span className="edition-row__pref font-mono">
                            <Star size={10} fill="currentColor" /> Preferred
                          </span>
                        )}
                        {isCurrent && <span className="edition-row__now font-mono">Viewing</span>}
                      </div>
                      <div className="edition-row__meta font-mono">
                        <span className={providerTagClass(a.provider)} style={{ fontSize: 9, padding: '1px 5px' }}>
                          {providerLabel(a.provider)}
                        </span>
                        {[a.releaseYear ?? a.releaseDate, a.trackCount ? `${a.trackCount} tracks` : null, a.label]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                      {!isCurrent && (
                        <div className="edition-row__evidence">
                          <span className={verdictClass(ev?.verdict)}>{VERDICT_LABELS[ev?.verdict ?? 'unknown']}</span>
                          {ev?.notes.map((n) => (
                            <span key={n} className="edition-note font-mono">
                              {n}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="edition-row__actions" onClick={(x) => x.stopPropagation()}>
                      {!isPref && (
                        <button
                          type="button"
                          className="btn--icon"
                          title="Always open this edition"
                          aria-label={`Prefer ${editionLabel(e)}`}
                          onClick={() => onSelect(a)}
                        >
                          <Star size={13} />
                        </button>
                      )}
                      {!isCurrent && (
                        <button
                          type="button"
                          className="btn--icon"
                          title="Not the same album: stop grouping it here"
                          aria-label={`Not the same album: ${a.title}`}
                          onClick={() => editionPrefs.split(baseKey, a.id)}
                        >
                          <Unlink size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}

          <div className="edition-panel__foot font-mono">
            <span>
              Matched by artist and title; checked with ISRCs, durations, tracklists and barcodes.
            </span>
            <span className="edition-panel__foot-actions">
              {splitIds.length > 0 && (
                <button type="button" className="edition-link" onClick={() => setSplitOpen((s) => !s)}>
                  <Link2 size={11} /> {splitIds.length} ungrouped
                </button>
              )}
              {preferredId && (
                <button type="button" className="edition-link" onClick={() => editionPrefs.clearPreferred(baseKey)}>
                  <RotateCcw size={11} /> Pick automatically
                </button>
              )}
            </span>
          </div>
          {splitOpen && splitIds.length > 0 && (
            <div className="edition-panel__splits font-mono">
              {splitIds.map((id) => (
                <button key={id} type="button" className="edition-link" onClick={() => editionPrefs.unsplit(baseKey, id)}>
                  Regroup {getRememberedAlbumSummary(id)?.title ?? editionPrefs.summary(id)?.title ?? 'album'}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

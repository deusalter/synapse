import React from 'react';
import type { AlbumSummary } from '../../../types/synapse';
import { AlbumSleeveCard, providerLabel } from '../_shared';
import { KIND_LABELS, type AlbumGroup } from './editionModel';
import { requestEditionPanel } from './useEditions';
import './editions.css';

export interface UnifiedAlbumCardProps {
  group: AlbumGroup;
  saved?: boolean;
  onOpen: (album: AlbumSummary) => void;
  onPlay: (album: AlbumSummary) => void;
  onArtistClick?: (album: AlbumSummary) => void;
  onToggleSave?: (album: AlbumSummary) => void;
  onRemoveSaved?: (album: AlbumSummary) => void;
  showDualActions?: boolean;
  hideArtist?: boolean;
  showProvider?: boolean;
}

/** One card per work: shows the preferred/representative edition plus an "N editions" badge. */
const UnifiedAlbumCardInner: React.FC<UnifiedAlbumCardProps> = ({ group, onOpen, ...rest }) => {
  const album = group.primary.album;
  const count = group.editions.length;
  const providers = Array.from(new Set(group.editions.map((e) => e.album.provider)));
  const summary = group.editions
    .map((e) => `${KIND_LABELS[e.kind]} · ${providerLabel(e.album.provider)}${e.album.releaseYear ? ` · ${e.album.releaseYear}` : ''}`)
    .join('\n');

  return (
    <div className="edition-card">
      <AlbumSleeveCard album={album} onOpen={onOpen} {...rest} />
      {count > 1 && (
        <button
          type="button"
          className="edition-card__badge font-mono"
          title={`${count} editions${group.preferred ? ' · your pick shown' : ''}\n${summary}`}
          aria-label={`${count} editions of ${group.baseTitle}. Choose edition`}
          onClick={(e) => {
            e.stopPropagation();
            requestEditionPanel(album.id);
            onOpen(album);
          }}
        >
          <span className="edition-card__stack" aria-hidden />
          {count} editions
          <span className="edition-card__dots" aria-hidden>
            {providers.map((p) => (
              <i key={p} className={`edition-dot edition-dot--${p}`} />
            ))}
          </span>
          {group.preferred && <span className="edition-card__pin" aria-hidden>★</span>}
        </button>
      )}
    </div>
  );
};

export const UnifiedAlbumCard = React.memo(UnifiedAlbumCardInner);

import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  classifyListen,
  computeStats,
  formatHour,
  formatListenTime,
  monthlyRecap,
  shiftMonth,
  type ListenKind,
  type RankedEntry,
} from '../../services/listeningInsights';
import { useListeningHistory } from '../../hooks/useListeningHistory';
import { ArtworkPlate } from '../visual/ArtworkPlate';
import { formatDuration, formatRelativeTime } from './_shared';
import './PersonalShelves.css';

type Scope = 'month' | '30d' | 'all';

const KIND_LABEL: Record<ListenKind, string> = {
  completed: 'Full listen',
  partial: 'Partial',
  skip: 'Skipped',
  accidental: 'Mis-click',
};

const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

const Bars: React.FC<{ values: number[]; labels?: string[]; title: (v: number, i: number) => string }> = ({
  values,
  labels,
  title,
}) => {
  const max = Math.max(1, ...values);
  const peak = values.indexOf(Math.max(...values));
  return (
    <>
      <div className="ps-bars" role="img" aria-label={values.map((v, i) => title(v, i)).join(', ')}>
        {values.map((v, i) => (
          <div
            key={i}
            title={title(v, i)}
            data-peak={v > 0 && i === peak ? '1' : undefined}
            data-empty={v === 0 ? '1' : undefined}
            style={{ height: `${Math.max(2, (v / max) * 100)}%` }}
          />
        ))}
      </div>
      {labels ? (
        <div className="ps-axis font-mono">
          {labels.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
      ) : null}
    </>
  );
};

const RankList: React.FC<{ title: string; rows: RankedEntry[] }> = ({ title, rows }) => {
  const max = Math.max(1, ...rows.map((r) => r.listenedMs));
  return (
    <div className="ps-panel">
      <span className="ps-panel__title font-mono">{title}</span>
      {rows.length === 0 ? <span className="ps-note">Nothing yet.</span> : null}
      {rows.map((r, i) => (
        <div key={r.key} className="ps-rank">
          <span className="ps-rank__n font-mono">{i + 1}</span>
          <ArtworkPlate url={r.artworkUrl} alt={r.label} size={32} />
          <span style={{ minWidth: 0 }}>
            <span className="ps-rank__label" style={{ display: 'block' }}>
              {r.label}
              {r.sublabel ? <span className="ps-rank__sub"> · {r.sublabel}</span> : null}
            </span>
            <span className="ps-rank__bar" style={{ display: 'block', width: `${(r.listenedMs / max) * 100}%` }} />
          </span>
          <span className="ps-rank__sub font-mono">
            {r.listens}× · {formatListenTime(r.listenedMs)}
          </span>
        </div>
      ))}
    </div>
  );
};

export const ListeningStats: React.FC = () => {
  const { events, loaded } = useListeningHistory();
  const [scope, setScope] = useState<Scope>('month');
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return { year: d.getFullYear(), month: d.getMonth() };
  });
  const [showMisclicks, setShowMisclicks] = useState(false);

  const recap = useMemo(() => monthlyRecap(events, month.year, month.month), [events, month]);
  const stats = useMemo(() => {
    if (scope === 'month') return recap.stats;
    const now = Date.now();
    if (scope === '30d') return computeStats(events, now - 30 * 86_400_000, now + 1);
    const oldest = events.length ? events[events.length - 1].startedAt : now;
    return computeStats(events, oldest, now + 1);
  }, [scope, recap, events]);

  const history = useMemo(() => {
    const rows = events.map((e) => ({ e, kind: classifyListen(e) }));
    return (showMisclicks ? rows : rows.filter((r) => r.kind !== 'accidental')).slice(0, 24);
  }, [events, showMisclicks]);

  if (!loaded || events.length === 0) return null;

  const now = new Date();
  const atCurrentMonth = month.year === now.getFullYear() && month.month === now.getMonth();
  const step = (delta: number) => {
    const r = shiftMonth(month, delta);
    setMonth({ year: r.year, month: r.month });
  };
  const deliberate = stats.completedListens + stats.partialListens + stats.skips;

  return (
    <section className="ps-shelf" aria-label="Listening ledger">
      <div className="ps__masthead">
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
          <h2 className="ps__title font-display">Listening Ledger</h2>
          <span className="ps__kicker font-mono">Mis-clicks are logged, never counted</span>
        </div>
        <div className="ps-tabs">
          {(
            [
              ['month', 'Month'],
              ['30d', '30 days'],
              ['all', 'All time'],
            ] as Array<[Scope, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={scope === id ? 'btn btn--active' : 'btn'}
              style={{ padding: '5px 11px', fontSize: 12, boxShadow: 'none' }}
              onClick={() => setScope(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="ps-ledger print-plate">
        {scope === 'month' ? (
          <div className="ps-recap">
            <div className="ps-ledger__bar">
              <span className="ps__kicker font-mono">Monthly recap · {recap.range.label}</span>
              <span style={{ display: 'inline-flex', gap: 4 }}>
                <button type="button" className="btn" style={{ padding: '3px 7px' }} onClick={() => step(-1)} aria-label="Previous month">
                  <ChevronLeft size={13} />
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ padding: '3px 7px' }}
                  onClick={() => step(1)}
                  disabled={atCurrentMonth}
                  aria-label="Next month"
                >
                  <ChevronRight size={13} />
                </button>
              </span>
            </div>
            <div className="ps-recap__headline font-display">{recap.headline}</div>
            {recap.lines.length ? (
              <ul className="ps-recap__lines">
                {recap.lines.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <div className="ps-kpis">
          <div className="ps-kpi">
            <span className="ps-kpi__value font-display">{formatListenTime(stats.listenedMs)}</span>
            <span className="ps-kpi__label font-mono">Listened</span>
          </div>
          <div className="ps-kpi">
            <span className="ps-kpi__value font-display">{stats.completedListens}</span>
            <span className="ps-kpi__label font-mono">Full listens</span>
            <span className="ps-kpi__hint">{stats.partialListens} partial</span>
          </div>
          <div className="ps-kpi">
            <span className="ps-kpi__value font-display">{Math.round(stats.completionRate * 100)}%</span>
            <span className="ps-kpi__label font-mono">Finished</span>
            <span className="ps-kpi__hint">of {deliberate} deliberate plays</span>
          </div>
          <div className="ps-kpi">
            <span className="ps-kpi__value font-display">{stats.skips}</span>
            <span className="ps-kpi__label font-mono">Skips</span>
          </div>
          <div className="ps-kpi">
            <span className="ps-kpi__value font-display">{stats.accidentalClicks}</span>
            <span className="ps-kpi__label font-mono">Mis-clicks</span>
            <span className="ps-kpi__hint">under 5s, excluded</span>
          </div>
          <div className="ps-kpi">
            <span className="ps-kpi__value font-display">{stats.distinctArtists}</span>
            <span className="ps-kpi__label font-mono">Artists</span>
            <span className="ps-kpi__hint">{stats.newArtists.length} new · {stats.longestStreakDays}d streak</span>
          </div>
        </div>

        <div className="ps-ledger__grid">
          <div className="ps-panel">
            <span className="ps-panel__title font-mono">
              By hour{stats.peakHour !== null ? ` · peak ${formatHour(stats.peakHour)}` : ''}
            </span>
            <Bars
              values={stats.hourly}
              labels={['12am', '6am', '12pm', '6pm', '11pm']}
              title={(v, h) => `${formatHour(h)}: ${formatListenTime(v)}`}
            />
          </div>
          <div className="ps-panel">
            <span className="ps-panel__title font-mono">By weekday</span>
            <Bars values={stats.weekday} labels={WEEKDAYS} title={(v, d) => `${WEEKDAYS[d]}: ${formatListenTime(v)}`} />
          </div>
          {stats.daily.length > 1 ? (
            <div className="ps-panel">
              <span className="ps-panel__title font-mono">
                Day by day{stats.busiestDay ? ` · busiest ${stats.busiestDay.dateKey}` : ''}
              </span>
              <Bars
                values={stats.daily.slice(-62).map((d) => d.listenedMs)}
                title={(v, i) => `${stats.daily.slice(-62)[i].dateKey}: ${formatListenTime(v)}`}
              />
            </div>
          ) : null}
        </div>

        <div className="ps-ledger__grid">
          <RankList title="Top artists" rows={stats.topArtists} />
          <RankList title="Top albums" rows={stats.topAlbums} />
          <RankList title="Top tracks" rows={stats.topTracks} />
        </div>

        <div className="ps-panel">
          <div className="ps-ledger__bar">
            <span className="ps-panel__title font-mono">Recent plays</span>
            <label className="ps-note font-mono" style={{ display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
              <input type="checkbox" checked={showMisclicks} onChange={(e) => setShowMisclicks(e.target.checked)} />
              Show mis-clicks
            </label>
          </div>
          <div className="ps-history">
            {history.map(({ e, kind }) => (
              <div key={`${e.track.id}-${e.startedAt}`} className="ps-history__row" data-kind={kind}>
                <span className="ps-kind font-mono" data-kind={kind}>
                  {KIND_LABEL[kind]}
                </span>
                <span className="ps-rank__label">
                  {e.track.title}
                  <span className="ps-rank__sub"> · {e.track.artistName}</span>
                </span>
                <span className="ps-rank__sub font-mono">
                  {formatDuration(e.playedMs)} of {formatDuration(e.track.durationMs)}
                </span>
                <span className="ps-rank__sub font-mono">{formatRelativeTime(e.startedAt)}</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
};

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  type AudioEngineSettings,
  type AudioEngineStatus,
  type EqBand,
  type EqFilterKind,
  type NormalizationMode,
  type OutputDeviceInfo,
  type ResamplerQuality,
  EQ_PRESETS,
  FILTER_LABEL,
  MAX_EQ_BANDS,
  NORMALIZATION_SOURCE_LABEL,
  band,
  clamp,
  curvePath,
  describeOutput,
  eqCurve,
  formatDb,
  formatHz,
  formatRate,
  hasGain,
  peakBoostDb,
} from './audioSettingsModel';
import './AudioSettings.css';
import { isMac } from '../../services/platform';

const RESAMPLER_OPTIONS: Array<{ id: ResamplerQuality; title: string; spec: string }> = [
  { id: 'high', title: 'High', spec: '64-tap sinc · cleanest' },
  { id: 'balanced', title: 'Balanced', spec: '32-tap sinc' },
  { id: 'fast', title: 'Fast', spec: 'Linear · lowest CPU' },
];

const NORMALIZATION_OPTIONS: Array<{ id: NormalizationMode; title: string; spec: string }> = [
  { id: 'off', title: 'Off', spec: 'Tracks play as mastered' },
  { id: 'track', title: 'Track', spec: 'Every song at the same loudness' },
  { id: 'album', title: 'Album', spec: 'Keeps loud and quiet songs of an album as intended' },
];

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: Array<{ id: T; title: string; spec: string }>;
  onChange: (v: T) => void;
}) {
  return (
    <div className="aus-seg" role="radiogroup" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={props.value === o.id}
          className={props.value === o.id ? 'aus-seg-opt is-on' : 'aus-seg-opt'}
          onClick={() => props.onChange(o.id)}
        >
          <span className="aus-seg-title">{o.title}</span>
          <span className="aus-seg-spec">{o.spec}</span>
        </button>
      ))}
    </div>
  );
}

function Toggle(props: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="aus-toggle">
      <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.target.checked)} />
      <span>
        <span className="aus-toggle-label">{props.label}</span>
        {props.hint && <span className="aus-hint">{props.hint}</span>}
      </span>
    </label>
  );
}

const CURVE_W = 560;
const CURVE_H = 150;

function EqCurve({ settings }: { settings: AudioEngineSettings['eq'] }) {
  const path = useMemo(() => curvePath(eqCurve(settings), CURVE_W, CURVE_H), [settings]);
  const grid = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
  const x = (hz: number) => (Math.log10(hz / 20) / 3) * CURVE_W;
  return (
    <svg className="aus-curve" viewBox={`0 0 ${CURVE_W} ${CURVE_H}`} role="img" aria-label="Equalizer frequency response">
      {grid.map((hz) => (
        <g key={hz}>
          <line x1={x(hz)} x2={x(hz)} y1={0} y2={CURVE_H} className="aus-grid" />
          <text x={x(hz) + 3} y={CURVE_H - 4} className="aus-grid-label">
            {formatHz(hz)}
          </text>
        </g>
      ))}
      {[-10, -5, 5, 10].map((db) => (
        <line key={db} x1={0} x2={CURVE_W} y1={CURVE_H / 2 - (db / 15) * (CURVE_H / 2)} y2={CURVE_H / 2 - (db / 15) * (CURVE_H / 2)} className="aus-grid" />
      ))}
      <line x1={0} x2={CURVE_W} y1={CURVE_H / 2} y2={CURVE_H / 2} className="aus-zero" />
      <path d={path} className={settings.enabled ? 'aus-path' : 'aus-path is-off'} />
    </svg>
  );
}

function BandRow(props: { band: EqBand; index: number; onChange: (b: EqBand) => void; onRemove: () => void }) {
  const { band: b } = props;
  const set = (patch: Partial<EqBand>) => props.onChange({ ...b, ...patch });
  return (
    <div className={b.enabled ? 'aus-band' : 'aus-band is-off'} data-eq-band={props.index}>
      <input type="checkbox" aria-label={`Band ${props.index + 1} on`} checked={b.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
      <select aria-label="Filter type" value={b.kind} onChange={(e) => set({ kind: e.target.value as EqFilterKind })}>
        {(Object.keys(FILTER_LABEL) as EqFilterKind[]).map((k) => (
          <option key={k} value={k}>
            {FILTER_LABEL[k]}
          </option>
        ))}
      </select>
      <label className="aus-num">
        <span>Freq</span>
        <input
          type="range"
          min={0}
          max={1000}
          aria-label="Frequency"
          value={Math.round((Math.log10(b.freqHz / 20) / 3) * 1000)}
          onChange={(e) => set({ freqHz: Math.round(20 * Math.pow(1000, Number(e.target.value) / 1000)) })}
        />
        <output>{formatHz(b.freqHz)}</output>
      </label>
      <label className="aus-num">
        <span>Gain</span>
        <input
          type="range"
          min={-12}
          max={12}
          step={0.5}
          disabled={!hasGain(b.kind)}
          aria-label="Gain"
          value={b.gainDb}
          onChange={(e) => set({ gainDb: Number(e.target.value) })}
        />
        <output>{hasGain(b.kind) ? formatDb(b.gainDb) : '—'}</output>
      </label>
      <label className="aus-num aus-q">
        <span>Q</span>
        <input
          type="number"
          min={0.1}
          max={18}
          step={0.1}
          aria-label="Q"
          value={b.q}
          onChange={(e) => set({ q: clamp(Number(e.target.value), 0.1, 18) })}
        />
      </label>
      <button type="button" className="aus-icon-btn" aria-label={`Remove band ${props.index + 1}`} onClick={props.onRemove}>
        ×
      </button>
    </div>
  );
}

/** Audio engine settings: output device, exclusive mode, resampling, loudness, parametric EQ. */
export const AudioSettings: React.FC = () => {
  const [settings, setSettings] = useState<AudioEngineSettings | null>(null);
  const [devices, setDevices] = useState<OutputDeviceInfo[]>([]);
  const [status, setStatus] = useState<AudioEngineStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [profileName, setProfileName] = useState('');
  const [profileDevice, setProfileDevice] = useState('');
  const saveTimer = useRef<number | null>(null);
  const pending = useRef<AudioEngineSettings | null>(null);
  const settingsRef = useRef<AudioEngineSettings | null>(null);
  settingsRef.current = settings;

  const refreshDevices = useCallback(async () => {
    try {
      setDevices(await invoke<OutputDeviceInfo[]>('audio_list_output_devices'));
    } catch (e) {
      setError(`Couldn't list output devices: ${errText(e)}`);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await invoke<AudioEngineStatus>('audio_get_status'));
    } catch {
      /* status is informational */
    }
  }, []);

  useEffect(() => {
    let alive = true;
    invoke<AudioEngineSettings>('audio_get_settings')
      .then((s) => alive && setSettings(s))
      .catch((e) => alive && setError(`Couldn't load audio settings: ${errText(e)}`));
    void refreshDevices();
    void refreshStatus();
    const poll = window.setInterval(() => void refreshStatus(), 2000);
    const unlisten = [
      listen<AudioEngineSettings>('synapse://audio-settings', (e) => {
        if (!pending.current) setSettings(e.payload);
      }),
      listen('synapse://audio-output', () => {
        void refreshStatus();
        void refreshDevices();
      }),
      listen('synapse://audio-normalization', () => void refreshStatus()),
    ];
    return () => {
      alive = false;
      window.clearInterval(poll);
      unlisten.forEach((p) => void p.then((f) => f()));
    };
  }, [refreshDevices, refreshStatus]);

  const flush = useCallback(async () => {
    const next = pending.current;
    pending.current = null;
    saveTimer.current = null;
    if (!next) return;
    try {
      const applied = await invoke<AudioEngineSettings>('audio_set_settings', { settings: next });
      if (!pending.current) setSettings(applied);
      setError(null);
      void refreshStatus();
    } catch (e) {
      setError(`Couldn't apply audio settings: ${errText(e)}`);
    }
  }, [refreshStatus]);

  /** Optimistic update; EQ drags are coalesced so the engine gets ~10 updates/s. */
  const update = useCallback(
    (patch: (s: AudioEngineSettings) => AudioEngineSettings, debounceMs = 0) => {
      const cur = pending.current ?? settingsRef.current;
      if (!cur) return;
      const next = patch(cur);
      pending.current = next;
      setSettings(next);
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => void flush(), debounceMs);
    },
    [flush]
  );

  useEffect(() => () => {
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current);
      void flush();
    }
  }, [flush]);

  const callProfile = async (cmd: string, args: Record<string, unknown>) => {
    try {
      if (pending.current) await flush();
      setSettings(await invoke<AudioEngineSettings>(cmd, args));
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  };

  if (!settings) {
    return (
      <div className="aus-root" data-audio-settings>
        {error ? <div className="aus-error">{error}</div> : <div className="aus-hint">Loading audio engine…</div>}
      </div>
    );
  }

  const eq = settings.eq;
  const setEq = (p: Partial<AudioEngineSettings['eq']>, debounce = 100) =>
    update((s) => ({ ...s, eq: { ...s.eq, ...p }, activeProfile: null }), debounce);
  const boost = peakBoostDb(eq);
  const chosenMissing = settings.outputDevice !== null && !devices.some((d) => d.name === settings.outputDevice);
  const norm = status?.normalization;

  return (
    <div className="aus-root" data-audio-settings>
      {error && (
        <div className="aus-error" role="alert">
          {error}
        </div>
      )}

      <section className="aus-card" aria-labelledby="aus-output">
        <header>
          <h3 id="aus-output">Output</h3>
          <button type="button" className="aus-btn" onClick={() => void refreshDevices()}>
            Refresh devices
          </button>
        </header>
        <label className="aus-field">
          <span>Play through</span>
          <select
            value={settings.outputDevice ?? ''}
            onChange={(e) => update((s) => ({ ...s, outputDevice: e.target.value || null }))}
            data-audio-device
          >
            <option value="">{isMac ? 'System default output' : 'System default (follows Windows)'}</option>
            {devices.map((d) => (
              <option key={d.name} value={d.name}>
                {d.name}
                {d.sampleRate ? ` · ${formatRate(d.sampleRate)}` : ''}
                {d.isDefault ? ' · default' : ''}
              </option>
            ))}
            {chosenMissing && <option value={settings.outputDevice!}>{settings.outputDevice} (not connected)</option>}
          </select>
        </label>
        <div className="aus-status" data-audio-status>
          <span>Local files &amp; streams: {describeOutput(status?.local)}</span>
          <span>Spotify: {describeOutput(status?.spotify)}</span>
          {[status?.local.note, status?.spotify.note]
            .filter((n, i, a): n is string => !!n && a.indexOf(n) === i)
            .map((n) => (
              <span key={n} className="aus-note">
                {n}
              </span>
            ))}
          {(status?.localHeld || status?.spotifyHeld) && (
            <span className="aus-note">Output paused after the device disconnected. Press play to continue.</span>
          )}
        </div>
        <Toggle
          checked={settings.pauseOnDeviceLoss}
          onChange={(v) => update((s) => ({ ...s, pauseOnDeviceLoss: v }))}
          label="Pause when headphones disconnect"
          hint="Off: playback moves to the next available device. Either way it switches back when a chosen device reconnects."
        />
        {/* WASAPI exclusive mode is Windows-only; Core Audio output on macOS is always shared. */}
        {!isMac && (
        <Toggle
          checked={settings.exclusiveMode}
          onChange={(v) => update((s) => ({ ...s, exclusiveMode: v }))}
          label="Exclusive mode (WASAPI)"
          hint="Takes over the device and plays at the file's own sample rate when the hardware supports it. Other apps go silent while Synapse plays. Falls back to shared mode if the device refuses."
        />
        )}
      </section>

      <section className="aus-card" aria-labelledby="aus-quality">
        <header>
          <h3 id="aus-quality">Resampling</h3>
        </header>
        <p className="aus-hint">Used when a track's sample rate differs from the device's.</p>
        <Segmented label="Resampler quality" value={settings.resampler} options={RESAMPLER_OPTIONS} onChange={(v) => update((s) => ({ ...s, resampler: v }))} />
      </section>

      <section className="aus-card" aria-labelledby="aus-loudness">
        <header>
          <h3 id="aus-loudness">Volume normalization</h3>
        </header>
        <Segmented
          label="Normalization"
          value={settings.normalization.mode}
          options={NORMALIZATION_OPTIONS}
          onChange={(v) => update((s) => ({ ...s, normalization: { ...s.normalization, mode: v } }))}
        />
        {settings.normalization.mode !== 'off' && (
          <>
            <label className="aus-field">
              <span>Target loudness</span>
              <input
                type="range"
                min={-23}
                max={-10}
                step={1}
                value={settings.normalization.targetLufs}
                onChange={(e) =>
                  update((s) => ({ ...s, normalization: { ...s.normalization, targetLufs: Number(e.target.value) } }), 250)
                }
              />
              <output>{settings.normalization.targetLufs} LUFS</output>
            </label>
            <Toggle
              checked={settings.normalization.preventClipping}
              onChange={(v) => update((s) => ({ ...s, normalization: { ...s.normalization, preventClipping: v } }))}
              label="Prevent clipping"
              hint="Holds the gain back so a track's loudest peak stays below full scale."
            />
          </>
        )}
        <div className="aus-status">
          {norm && settings.normalization.mode !== 'off' && (
            <span>
              Now (local/streamed): {NORMALIZATION_SOURCE_LABEL[norm.source] ?? norm.source}
              {norm.source !== 'none' && norm.source !== 'pending' ? ` · ${formatDb(norm.gainDb)}` : ''}
              {norm.loudnessLufs != null ? ` · ${norm.loudnessLufs.toFixed(1)} LUFS` : ''}
              {norm.albumTracksMeasured ? ` · ${norm.albumTracksMeasured} album tracks` : ''}
            </span>
          )}
          <span className="aus-hint">
            Uses ReplayGain tags when present, otherwise measures loudness (EBU R128) and remembers it. Album mode measures the rest of a
            local album in the background. Spotify uses its own loudness data.
          </span>
          {status?.spotifyNormalizationPending && (
            <span className="aus-note">Spotify picks up this change the next time it connects (restart the app or reconnect Spotify).</span>
          )}
        </div>
      </section>

      <section className="aus-card" aria-labelledby="aus-eq">
        <header>
          <h3 id="aus-eq">Equalizer</h3>
          <Toggle checked={eq.enabled} onChange={(v) => setEq({ enabled: v }, 0)} label={eq.enabled ? 'On' : 'Off'} />
        </header>
        <EqCurve settings={eq} />
        {eq.enabled && boost > 0.5 && (
          <span className="aus-note">
            Curve peaks at {formatDb(boost)}. Lower the preamp by about that much to keep headroom; a limiter stops clipping either way.
          </span>
        )}
        <div className="aus-row">
          <label className="aus-field">
            <span>Preamp</span>
            <input type="range" min={-24} max={12} step={0.5} value={eq.preampDb} onChange={(e) => setEq({ preampDb: Number(e.target.value) })} />
            <output>{formatDb(eq.preampDb)}</output>
          </label>
          <label className="aus-field">
            <span>Preset</span>
            <select
              value=""
              onChange={(e) => {
                const p = EQ_PRESETS.find((x) => x.name === e.target.value);
                if (p) setEq({ enabled: true, preampDb: p.preampDb, bands: p.bands.map((b) => ({ ...b })) }, 0);
              }}
            >
              <option value="">Load a preset…</option>
              {EQ_PRESETS.map((p) => (
                <option key={p.name}>{p.name}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="aus-bands">
          {eq.bands.map((b, i) => (
            <BandRow
              key={i}
              band={b}
              index={i}
              onChange={(nb) => setEq({ bands: eq.bands.map((x, j) => (j === i ? nb : x)) })}
              onRemove={() => setEq({ bands: eq.bands.filter((_, j) => j !== i) }, 0)}
            />
          ))}
          <button
            type="button"
            className="aus-btn"
            disabled={eq.bands.length >= MAX_EQ_BANDS}
            onClick={() => setEq({ bands: [...eq.bands, band('peaking', 1000)] }, 0)}
          >
            Add band ({eq.bands.length}/{MAX_EQ_BANDS})
          </button>
        </div>

        <div className="aus-profiles">
          <h4>Headphone profiles</h4>
          {settings.eqProfiles.length === 0 && <span className="aus-hint">Save the current curve to switch back to it later.</span>}
          {settings.eqProfiles.map((p) => (
            <div key={p.name} className={settings.activeProfile === p.name ? 'aus-profile is-on' : 'aus-profile'}>
              <span className="aus-profile-name">{p.name}</span>
              <span className="aus-hint">{p.device ? `Loads automatically on ${p.device}` : 'Manual'}</span>
              <button type="button" className="aus-btn" onClick={() => void callProfile('audio_load_eq_profile', { name: p.name })}>
                Load
              </button>
              <button type="button" className="aus-btn" onClick={() => void callProfile('audio_delete_eq_profile', { name: p.name })}>
                Delete
              </button>
            </div>
          ))}
          <form
            className="aus-row"
            onSubmit={(e) => {
              e.preventDefault();
              if (!profileName.trim()) return;
              void callProfile('audio_save_eq_profile', { name: profileName.trim(), device: profileDevice || null }).then(() => setProfileName(''));
            }}
          >
            <input placeholder="Profile name, e.g. HD 650" value={profileName} maxLength={60} onChange={(e) => setProfileName(e.target.value)} />
            <select value={profileDevice} onChange={(e) => setProfileDevice(e.target.value)} aria-label="Bind to device">
              <option value="">Don't bind to a device</option>
              {devices.map((d) => (
                <option key={d.name} value={d.name}>
                  Use on {d.name}
                </option>
              ))}
            </select>
            <button type="submit" className="aus-btn" disabled={!profileName.trim()}>
              Save current curve
            </button>
          </form>
        </div>
      </section>
    </div>
  );
};

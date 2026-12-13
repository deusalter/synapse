import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Clock3, EyeOff, Activity, Download, Gauge, Keyboard } from 'lucide-react';
import { isTauriRuntime } from '../../services/bridge';
import { actions, autoCheck, bind, checkUpdate, installUpdate, refreshDesktop, setPrivate, setTimer, useDesktop, type Action } from '../../services/desktop';
import { usePlayerStore } from '../../stores/playerStore';
import { getPerfPref, setPerfPref, type PerfPref } from '../../services/perfTier';
import { formatMacShortcut, isMac } from '../../services/platform';
import './DesktopSettings.css';

const native = isTauriRuntime();
const error = (e: unknown) => usePlayerStore.getState().pushToast('error', String(e));

export function ListeningSettings() {
  const status = useDesktop(s => s.status);
  const [now, setNow] = useState(Date.now);
  const [minutes, choose] = useState(30);
  const [busy,setBusy] = useState(false);
  const until = status?.sleepUntil ?? 0;
  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (until <= Date.now()) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [until]);
  const remaining = Math.max(0,Math.ceil((until-now)/1000));
  const save = async (op: Promise<unknown>) => {
    setBusy(true);
    try { await op; } catch(e) { error(e); } finally { setBusy(false); }
  };
  return <div className="desktop-options">
    <div className="desktop-row">
      <div><strong><EyeOff/>Private listening</strong>
        <p>{isMac
          ? 'Pause history, queue restoration updates, social sharing and Now Playing details in Control Center. Streaming services still receive playback requests.'
          : 'Pause history, queue restoration updates, social sharing and Windows media details. Streaming services still receive playback requests.'}</p></div>
      <button type="button" role="switch" aria-label="Private listening" aria-checked={!!status?.private} className={'btn ' + (status?.private ? 'btn--active' : '')}
        disabled={!status || busy} onClick={() => void save(setPrivate(!status?.private))}>{status?.private ? 'On' : 'Off'}</button>
    </div>
    <div className="desktop-row">
      <div><strong><Clock3/>Sleep timer</strong>
        <p>{native ? 'Fade over the last 30 seconds, then pause and restore your volume.' : 'Available in the Windows app.'}</p></div>
      <div className="desktop-controls">{remaining > 0 ?
        <span className="font-mono" role="timer">{Math.floor(remaining/60)}m {String(remaining%60).padStart(2,'0')}s</span> :
        <select className="btn" aria-label="Sleep duration" disabled={!native} value={minutes} onChange={e => choose(Number(e.target.value))}>
          {[1,5,10,15,20,30,45,60,90,120,180].map(m => <option value={m} key={m}>{m} min</option>)}
        </select>}
        <button type="button" className="btn" disabled={!native || busy} onClick={() => void save(setTimer(remaining ? 0 : minutes))}>{remaining ? 'Cancel timer' : 'Start timer'}</button>
      </div>
    </div>
  </div>;
}

export function GlobalKeys() {
  const bindings = useDesktop(s => s.bindings);
  const [capture, setCapture] = useState<Action | null>(null);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!capture) return;
    const keydown = (e: KeyboardEvent) => {
      if (e.code === 'Tab') { setCapture(null); return; }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') { setCapture(null); return; }
      if (['Control','Alt','Shift','Meta'].includes(e.key) || e.repeat) return;
      if (isMac) {
        // macOS: Cmd is stored as CmdOrCtrl (global-hotkey maps it to Super on macOS), Option as Alt.
        if (!(e.metaKey || e.ctrlKey || e.altKey) || !/^(Key[A-Z]|Digit[0-9]|Arrow(Left|Right|Up|Down)|Space|F([1-9]|1[0-2]))$/.test(e.code)) {
          setMessage('Hold ⌘, ⌃ or ⌥ and press a letter, number, arrow, Space or function key.'); return;
        }
      } else
      if (!(e.ctrlKey || e.altKey) || e.metaKey || !/^(Key[A-Z]|Digit[0-9]|Arrow(Left|Right|Up|Down)|Space|F([1-9]|1[0-2]))$/.test(e.code)) {
        setMessage('Hold Ctrl or Alt and press a letter, number, arrow, Space or function key.'); return;
      }
      const key = [isMac && e.metaKey && 'CmdOrCtrl',e.ctrlKey && 'Ctrl',e.altKey && 'Alt',e.shiftKey && 'Shift',e.code.replace(/^(Key|Digit)/,'')].filter(Boolean).join('+');
      setCapture(null);
      setMessage('');
      void bind(capture,key).catch(e => setMessage(String(e)));
    };
    window.addEventListener('keydown',keydown,true);
    return () => window.removeEventListener('keydown',keydown,true);
  },[capture]);
  return <div className="desktop-options">
    <strong><Keyboard/>Global shortcuts</strong>
    <p>{native
      ? isMac
        ? 'Control Synapse while working in another app. Hold ⌘, ⌃ or ⌥ and press a key. Escape cancels.'
        : 'Control Synapse while working in another app. Hold Ctrl or Alt and press a key. Escape cancels.'
      : 'Shortcuts are previewed here. Windows registration requires the desktop app.'}</p>
    <div className="desktop-keys">
      {(Object.keys(actions) as Action[]).map(a => <div className="desktop-row" key={a}><span>{actions[a]}</span>
        <div className="desktop-controls">
          <button className="btn" aria-label={'Set shortcut for ' + actions[a]} onBlur={() => setCapture(null)} onClick={() => {setCapture(a);setMessage('');}}>
            {capture === a ? 'Press keys…' : (bindings[a] && isMac ? formatMacShortcut(bindings[a]) : bindings[a]) || 'Assign'}</button>
          {bindings[a] && <button className="btn" aria-label={'Clear ' + actions[a]} onClick={() => void bind(a,'').catch(error)}>Clear</button>}
        </div>
      </div>)}
    </div>
    <p role="status">{message}</p>
  </div>;
}

const PERF_CHOICES: [PerfPref, string][] = [['auto', 'Auto'], ['low', 'Low power'], ['full', 'Full']];

export function SystemSettings() {
  const { status, message, release, checking, checkAuto } = useDesktop();
  const playing = usePlayerStore(s => s.isPlaying || s.isBuffering);
  const [perf, choosePerf] = useState(getPerfPref);
  useEffect(() => { void refreshDesktop().catch(error); },[]);
  return <section className="print-plate desktop-system">
    <div className="desktop-options">
      <div className="desktop-row"><div><strong><Gauge/>Performance</strong>
        <p>Low power turns off blur and decorative animation and runs the visualizer at reduced resolution. Auto picks it on machines with 4 or fewer cores or 4 GB or less memory.</p></div>
        <div className="desktop-controls" role="radiogroup" aria-label="Performance">{PERF_CHOICES.map(([id, label]) =>
          <button type="button" key={id} role="radio" aria-checked={perf === id} className={'btn ' + (perf === id ? 'btn--active' : '')}
            onClick={() => { setPerfPref(id); choosePerf(id); }}>{label}</button>)}
        </div>
      </div>
    </div>
    <div className="desktop-options">
      <div className="desktop-row"><div><strong><Download/>Signed updates</strong>
        <p>{native ? `Check daily for a new ${isMac ? 'Mac' : 'Windows'} release. You choose when to install and restart.` : 'Available in the Windows app.'}</p></div>
        <div className="desktop-controls"><button className={'btn ' + (checkAuto ? 'btn--active' : '')} role="switch" aria-checked={checkAuto} disabled={!native} onClick={() => autoCheck(!checkAuto)}>Daily checks {checkAuto ? 'on' : 'off'}</button>
        <button className="btn" disabled={!native || checking} onClick={() => void checkUpdate()}>Check now</button></div>
      </div>
      <p role="status">{message}</p>
      {release && <button className="btn btn--primary" disabled={playing || checking} onClick={() => void installUpdate()}>{playing ? 'Pause before installing' : 'Install and restart'}</button>}
    </div>
    <div className="desktop-options">
      <div className="desktop-row"><strong><Activity/>Offline diagnostics</strong>
        <button className="btn" disabled={!native} onClick={() => void refreshDesktop().catch(error)}>Refresh</button>
      </div>
      <p>Local checks only. For a live stream test, go to Connections → Spotify.</p>
      {native && status ? <>
        <div className="desktop-row"><span>Output device</span><b>{status.output || 'No output detected'}</b></div>
        <div className="desktop-row"><span>Spotify session</span><b>{status.spotify ? 'Present' : 'Disconnected'}</b></div>
        <div className="desktop-row"><span>Local library</span><b>{status.localTracks} tracks</b></div>
        {status.folders.map(([path,ok]) => <div className="desktop-row" key={path}><span>{path}</span><b>{ok ? 'Available' : 'Unavailable'}</b></div>)}
      </> : <p>{native ? 'Checking devices and folders…' : 'Available in the Windows app.'}</p>}
    </div>
    <div className="desktop-options">
      <div className="desktop-row"><strong>Playback error log</strong>
        {!!status?.errors.length && <button className="btn" onClick={() => void invoke('clear_playback_errors').then(refreshDesktop).catch(error)}>Clear log</button>}
      </div>
      <p>The last 40 failures stay on this device. Private listening is excluded.</p>
      {status?.errors.length ? status.errors.map(([time,detail],i) => <div className="desktop-row" key={time + '-' + i}><time>{new Date(time).toLocaleString()}</time><span>{detail}</span></div>) : <p>No playback errors recorded.</p>}
    </div>
  </section>;
}

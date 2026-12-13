import { invoke } from '@tauri-apps/api/core';
import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import { create } from 'zustand';
import { usePlayerStore } from '../stores/playerStore';
import { isTauriRuntime } from './bridge';
import { isMac } from './platform';

export const actions = {
  togglePlayPause: 'Play or pause', prev: 'Previous track', next: 'Next track',
  louder: 'Volume up', quieter: 'Volume down', toggleMute: 'Mute or unmute',
};
export type Action = keyof typeof actions;
type Bindings = Partial<Record<Action, string>>;
export interface DesktopStatus {
  private: boolean;
  sleepUntil: number;
  errors: [number, string][];
  localTracks: number;
  folders: [string, boolean][];
  output: string | null;
  spotify: boolean;
}

const KEYS = 'synapse.globalShortcuts';
const AUTO = 'synapse.autoUpdates';
const LAST = 'synapse.lastUpdateCheck';
const PRIV = 'synapse.private';
const native = isTauriRuntime();

export const useDesktop = create<{
  status?: DesktopStatus; bindings: Bindings; checkAuto: boolean;
  release?: string | null; checking: boolean; message: string;
}>(() => ({
  bindings: {}, checkAuto: localStorage.getItem(AUTO) !== '0', checking: false, message: '',
}));

function run(action: Action) {
  const player = usePlayerStore.getState();
  if (action === 'louder' || action === 'quieter') {
    return player.setVolume(Math.max(0, Math.min(1, player.volume + (action === 'louder' ? .05 : -.05))));
  }
  return player[action]();
}

async function addBinding(action: Action, key: string) {
  if (native) await register(key, event => {
    if (event.state === 'Pressed') void run(action);
  });
}

export async function bind(action: Action, key: string) {
  const bindings = {...useDesktop.getState().bindings};
  const old = bindings[action];
  if (old === key) return;
  if (key && Object.values(bindings).includes(key)) throw Error('Already assigned in Synapse.');
  if (key) {
    try { await addBinding(action, key); }
    catch { throw Error(`${isMac ? 'macOS' : 'Windows'} could not reserve this shortcut. Try a different combination.`); }
  }
  try {
    if (native && old) await unregister(old);
  } catch {
    if (native && key) await unregister(key);
    throw Error('Could not release the previous shortcut.');
  }
  if (key) bindings[action] = key;
  else delete bindings[action];
  localStorage.setItem(KEYS, JSON.stringify(bindings));
  useDesktop.setState({ bindings });
}

export async function refreshDesktop() {
  const status = native ? await invoke<DesktopStatus>('desktop_status') : {
    private: localStorage.getItem(PRIV) === '1', sleepUntil: 0, errors: [], folders: [],
    localTracks: 0, output: null, spotify: false,
  };
  localStorage.setItem(PRIV, status.private ? '1' : '0');
  useDesktop.setState({status});
}

export async function setPrivate(enabled: boolean) {
  if (native) await invoke('set_private_listening', { enabled });
  localStorage.setItem(PRIV, enabled ? '1' : '0');
  useDesktop.setState(s => ({ status: s.status && {...s.status, private: enabled} }));
}

export async function setTimer(minutes: number) {
  const sleepUntil = await invoke<number>('sleep_timer', { minutes });
  useDesktop.setState(s => ({ status: s.status && {...s.status, sleepUntil} }));
}

export function autoCheck(enabled: boolean) {
  localStorage.setItem(AUTO, enabled ? '1' : '0');
  useDesktop.setState({checkAuto: enabled});
}

export async function checkUpdate(background = false) {
  if (!native || useDesktop.getState().checking) return;
  useDesktop.setState({checking: true, message: 'Checking for updates…'});
  try {
    const release = await invoke<string | null>('check_release');
    localStorage.setItem(LAST, String(Date.now()));
    useDesktop.setState({ release, message: release ? 'Version ' + release + ' is available.' : 'Synapse is up to date.' });
    if (background && release) usePlayerStore.getState().pushToast('info', 'Synapse ' + release + ' is available in Settings → System.');
  } catch (e) {
    useDesktop.setState({message: String(e), release: null});
  } finally { useDesktop.setState({checking: false}); }
}

export async function installUpdate() {
  const version = useDesktop.getState().release;
  if (!version) return;
  useDesktop.setState({checking: true, message: 'Downloading and verifying the update…'});
  try {
    await invoke('install_release', { version });
  } catch (e) {
    useDesktop.setState({message: String(e)});
  } finally { useDesktop.setState({checking: false}); }
}

// Run once per webview, independent of route and React's development remounts.
export async function startDesktop() {
  let saved: Bindings = {};
  try { saved = JSON.parse(localStorage.getItem(KEYS) || '{}') ?? {}; } catch { /* clean start */ }
  const bindings: Bindings = {};
  for (const action of Object.keys(actions) as Action[]) {
    const key = saved[action];
    if (!key || !(isMac ? /^(CmdOrCtrl|Ctrl|Alt)\+/ : /^(Ctrl|Alt)\+/).test(key)) continue;
    try { await addBinding(action, key); bindings[action] = key; }
    catch { usePlayerStore.getState().pushToast('warn', 'Shortcut unavailable · ' + key); }
  }
  useDesktop.setState({bindings});
  await refreshDesktop().catch(() => {});
  if (!native) return;
  const check = () => {
    if (useDesktop.getState().checkAuto && Date.now() - Number(localStorage.getItem(LAST)) > 86_400_000) {
      void checkUpdate(true);
    }
  };
  setTimeout(check, 10_000);
  setInterval(check, 86_400_000);
}

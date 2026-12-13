// One switch for "this machine is weak": every expensive effect gates on it
// instead of probing hardware itself. CSS reads `html[data-perf='low']`.

export type PerfPref = 'auto' | 'low' | 'full';

const KEY = 'synapse_perf_tier';
const listeners = new Set<() => void>();

function detectLow(): boolean {
  const nav = navigator as Navigator & { deviceMemory?: number };
  return (nav.hardwareConcurrency ?? 8) <= 4 || (nav.deviceMemory ?? 8) <= 4;
}

export function getPerfPref(): PerfPref {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === 'low' || raw === 'full' ? raw : 'auto';
  } catch {
    return 'auto';
  }
}

let low = false;

function apply(): void {
  const pref = getPerfPref();
  low = pref === 'low' || (pref === 'auto' && detectLow());
  document.documentElement.dataset.perf = low ? 'low' : 'full';
  listeners.forEach((fn) => fn());
}

/** True when expensive visuals should be reduced (weak hardware or user choice). */
export function isLowPerf(): boolean {
  return low;
}

export function setPerfPref(pref: PerfPref): void {
  try {
    if (pref === 'auto') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, pref);
  } catch {
    // storage unavailable: the choice lasts for this session only
  }
  apply();
}

export function onPerfChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

if (typeof document !== 'undefined') apply();

// Turns a stream of wheel events into whole "notches" for controls that step
// (seek ±5 s, volume ±5 %).
//
// Only used on macOS: a trackpad swipe there sends dozens of small, high-frequency
// deltas followed by a long momentum tail, so stepping once per event (or per
// 100 px) would scrub a whole track or slam the volume from one flick. Here a
// gesture always answers its first event straight away (so a mouse-wheel click
// feels immediate), then needs `stepPx` of travel and `minIntervalMs` between
// further steps, which caps a flick plus momentum at a handful of steps.

import { isMac } from './platform';

export interface WheelStepper {
  /** Signed travel for this event in px (positive = forward / louder). Returns whole steps (−1, 0 or 1). */
  (px: number, ctrlKey?: boolean): number;
}

/** Wheel delta in px regardless of the event's delta mode. */
export function wheelPx(e: { deltaMode: number }, raw: number): number {
  return e.deltaMode === 1 ? raw * 40 : e.deltaMode === 2 ? raw * 400 : raw;
}

export function createWheelStepper(stepPx: number, minIntervalMs: number, gestureGapMs = 220): WheelStepper {
  let accum = 0;
  let lastEventAt = -Infinity;
  let lastStepAt = -Infinity;
  return (px, ctrlKey = false) => {
    // Pinch-to-zoom on a trackpad reports as a ctrl+wheel: never a seek / volume change.
    if (ctrlKey || !Number.isFinite(px) || px === 0) return 0;
    const now = performance.now();
    const fresh = now - lastEventAt > gestureGapMs;
    lastEventAt = now;
    if (fresh) {
      accum = 0;
      // A resting finger can report sub-pixel jitter; that is not a gesture yet.
      if (Math.abs(px) < 1) return 0;
      lastStepAt = now;
      return px > 0 ? 1 : -1;
    }
    // Direction reversal mid-gesture starts the count again.
    if ((accum > 0 && px < 0) || (accum < 0 && px > 0)) accum = 0;
    accum = Math.max(-stepPx, Math.min(stepPx, accum + px));
    if (Math.abs(accum) < stepPx || now - lastStepAt < minIntervalMs) return 0;
    const dir = accum > 0 ? 1 : -1;
    accum = 0;
    lastStepAt = now;
    return dir;
  };
}

const macVolumeWheel = createWheelStepper(30, 70);

/**
 * Volume notches for one wheel event over a volume control: +1 louder, −1 quieter.
 * Windows keeps its one-notch-per-event behaviour; macOS paces trackpad swipes.
 */
export function volumeWheelStep(e: { deltaY: number; deltaMode: number; ctrlKey: boolean }): number {
  if (!isMac) return e.deltaY < 0 ? 1 : -1;
  return macVolumeWheel(wheelPx(e, -e.deltaY), e.ctrlKey);
}

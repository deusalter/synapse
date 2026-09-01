import { useEffect, useState } from 'react';
import { ditherField } from '../services/ditherField';
import { useThemeStore } from '../stores/themeStore';

export function prefersReducedMotion(): boolean {
  return useThemeStore.getState().sensoryLevel === 'hyperfocus' || ditherField.isReducedMotion();
}

/**
 * Keeps a component mounted for `exitMs` after `open` turns false, so it can
 * play an exit animation instead of vanishing. `closing` is true during that
 * window; render the exit animation (and disable pointer events) while it is.
 */
export function usePresence(open: boolean, exitMs: number): { mounted: boolean; closing: boolean } {
  const [lingering, setLingering] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);

  // Track open -> closed edges during render so the linger starts on the same frame.
  if (open !== wasOpen) {
    setWasOpen(open);
    setLingering(!open && !prefersReducedMotion());
  }

  useEffect(() => {
    if (!lingering) return;
    const timer = setTimeout(() => setLingering(false), exitMs);
    return () => clearTimeout(timer);
  }, [lingering, exitMs]);

  return { mounted: open || lingering, closing: !open && lingering };
}

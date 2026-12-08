import { useEffect, useRef } from 'react';

/**
 * Runs `refresh` every `intervalMs` while the screen is visible. When the tab is in the
 * background, the PC is locked or the phone screen is off, it stops, so an open screen left
 * overnight costs the server nothing. When the screen comes back it refreshes once at once
 * (if the last refresh is older than the interval) and carries on.
 */
export function usePolling(refresh: () => void, intervalMs: number, enabled = true): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    let lastRun = Date.now();

    const run = () => {
      lastRun = Date.now();
      refreshRef.current();
    };
    const start = () => {
      if (timer) return;
      timer = setInterval(run, intervalMs);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (Date.now() - lastRun >= intervalMs) run();
        start();
      } else {
        stop();
      }
    };

    if (document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, enabled]);
}

import { useEffect, useEffectEvent, useRef } from 'react';

export function useRevalidate(active: boolean, load: () => Promise<void>, paused = false) {
  const revalidate = useEffectEvent(load);
  const isPaused = useEffectEvent(() => paused);
  const resume = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!active) return;
    let pending = false;
    let queued = false;
    let disposed = false;

    function flush() {
      if (!queued || disposed || pending || isPaused() || document.visibilityState !== 'visible') return;
      queued = false;
      pending = true;
      void revalidate().finally(() => {
        pending = false;
        flush();
      });
    }

    function refresh() {
      if (document.visibilityState !== 'visible') return;
      queued = true;
      flush();
    }

    resume.current = flush;
    const interval = window.setInterval(refresh, 15_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      disposed = true;
      resume.current = null;
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active]);

  useEffect(() => {
    if (!paused) resume.current?.();
  }, [paused]);
}

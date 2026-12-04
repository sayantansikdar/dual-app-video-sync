import { useEffect, useState } from 'react';

/** Re-renders at roughly `fps` with the current server-clock time. */
export function useServerNow(serverNow: () => number, fps = 30): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    let raf = 0;
    let last = 0;
    const frame = (t: number) => {
      if (t - last >= 1000 / fps) {
        last = t;
        setNow(serverNow());
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    // rAF stops in hidden tabs; keep a slow fallback so state stays fresh.
    const id = setInterval(() => {
      if (document.visibilityState === 'hidden') setNow(serverNow());
    }, 1000);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(id);
    };
  }, [serverNow, fps]);
  return now;
}

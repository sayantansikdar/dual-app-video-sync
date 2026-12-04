export interface Ticker {
  stop(): void;
}

// Browsers clamp setInterval in background tabs (to 1 Hz, and to once a minute
// after a while in Chrome). Timers inside a dedicated Worker are not subject to
// the page's intensive throttling, so the sync loop keeps its cadence when a
// Display window is covered or minimised. Falls back to setInterval.
const WORKER_SOURCE = `let id; onmessage = (e) => { clearInterval(id); if (e.data > 0) id = setInterval(() => postMessage(0), e.data); };`;

export function createTicker(intervalMs: number, fn: () => void): Ticker {
  try {
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = () => fn();
    worker.postMessage(intervalMs);
    return {
      stop() {
        worker.postMessage(0);
        worker.terminate();
      },
    };
  } catch {
    const id = window.setInterval(fn, intervalMs);
    return { stop: () => clearInterval(id) };
  }
}

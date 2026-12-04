/**
 * Drift-correction policy, kept pure so it can be unit-tested without a browser.
 *
 * drift = actual - expected (ms). Positive means the Display is AHEAD.
 *
 *   |drift| <  DEADBAND_ENTER                 -> leave it alone (rate 1.0)
 *   DEADBAND_ENTER <= |drift| < HARD_SEEK     -> proportional playback-rate nudge
 *   |drift| >= HARD_SEEK (and cooldown over)  -> hard seek to expected + seek latency
 *
 * Why these numbers:
 * - 40 ms enter / 15 ms exit: below ~40 ms two screens look identical (about one
 *   frame at 30 fps, and the threshold where lip-sync error becomes noticeable).
 *   Exiting at 15 ms instead of 40 ms is hysteresis: without it the controller
 *   would flap on/off around the boundary as currentTime jitters.
 * - Rate nudge: rate = 1 - drift * GAIN, so drift decays exponentially with time
 *   constant 1/GAIN = 2 s, capped at +/-8 %. Browsers keep pitch at that range
 *   (preservesPitch), so it is invisible and inaudible, and it never stalls
 *   decoding the way a seek does.
 * - 750 ms hard-seek threshold: at the 8 % cap, 750 ms would take ~10 s to absorb
 *   by rate alone; past that, one visible jump is the better user experience.
 * - 2.5 s cooldown after a seek: a seek needs time to buffer and settle. Measuring
 *   drift before it settles and seeking again is the classic seek-storm loop.
 *   A new state version (a deliberate command) bypasses the cooldown.
 */
export const SYNC = {
  DEADBAND_ENTER_MS: 40,
  DEADBAND_EXIT_MS: 15,
  RATE_GAIN_PER_S: 0.5,
  MAX_RATE_DELTA: 0.08,
  HARD_SEEK_MS: 750,
  SEEK_COOLDOWN_MS: 2500,
  /**
   * Paused (or cued, waiting for a start) Displays snap to the exact position:
   * a seek while paused is cheap, and 10 ms guarantees every screen shows the
   * same 30 fps frame (33 ms) instead of possibly adjacent ones.
   */
  PAUSED_TOLERANCE_MS: 10,
  /** Initial guess for how long a seek takes before playback resumes. */
  INITIAL_SEEK_LATENCY_MS: 120,
  MAX_SEEK_LATENCY_MS: 1500,
  /** Initial guess for how long play() takes to actually start the media clock. */
  INITIAL_START_LATENCY_MS: 40,
  MAX_START_LATENCY_MS: 250,
} as const;

export type Decision =
  | { kind: 'none'; rate: 1 }
  | { kind: 'rate'; rate: number }
  | { kind: 'seek'; targetMs: number };

export interface DecisionInput {
  driftMs: number;
  expectedMs: number;
  playing: boolean;
  /** Currently inside a rate correction (for hysteresis). */
  correcting: boolean;
  now: number;
  lastSeekAt: number;
  seekLatencyMs: number;
  durationMs: number;
}

export function decide(input: DecisionInput): Decision {
  const { driftMs, expectedMs, playing, correcting, now, lastSeekAt, seekLatencyMs, durationMs } = input;
  const abs = Math.abs(driftMs);

  if (!playing) {
    if (abs > SYNC.PAUSED_TOLERANCE_MS) return { kind: 'seek', targetMs: expectedMs };
    return { kind: 'none', rate: 1 };
  }

  if (abs >= SYNC.HARD_SEEK_MS) {
    if (now - lastSeekAt < SYNC.SEEK_COOLDOWN_MS) return { kind: 'none', rate: 1 };
    // Land where the timeline will be once the seek completes, not where it is now.
    const target = Math.min(expectedMs + seekLatencyMs, durationMs);
    return { kind: 'seek', targetMs: target };
  }

  const threshold = correcting ? SYNC.DEADBAND_EXIT_MS : SYNC.DEADBAND_ENTER_MS;
  if (abs < threshold) return { kind: 'none', rate: 1 };

  const delta = clamp((driftMs / 1000) * SYNC.RATE_GAIN_PER_S, -SYNC.MAX_RATE_DELTA, SYNC.MAX_RATE_DELTA);
  return { kind: 'rate', rate: round3(1 - delta) };
}

/**
 * Seek latency estimate: an exponentially weighted average of how far behind a
 * Display ended up right after its previous hard seeks. Clamped so one stalled
 * network request cannot make every future seek overshoot by seconds.
 */
export function updateSeekLatency(previousMs: number, observedLagMs: number): number {
  const next = previousMs * 0.6 + (previousMs + observedLagMs) * 0.4;
  return clamp(next, 0, SYNC.MAX_SEEK_LATENCY_MS);
}

/**
 * Start (pre-roll) latency: play() is called this long before the start anchor
 * so the media clock is actually running at the anchor. Learned from how late
 * the previous start landed; bounded so one hiccup cannot cause an early start
 * of more than a quarter second.
 */
export function updateStartLatency(previousMs: number, observedLateMs: number): number {
  return clamp(previousMs + observedLateMs * 0.5, 0, SYNC.MAX_START_LATENCY_MS);
}

/** Median of a small window: discards single-sample currentTime jitter. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

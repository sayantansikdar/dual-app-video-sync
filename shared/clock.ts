/**
 * NTP-style clock offset estimation.
 *
 * Client sends t0 (its clock), server replies with serverTime, client receives at
 * t1. Assuming a symmetric path, the server read its clock at local time
 * (t0 + t1) / 2, so offset = serverTime - (t0 + t1) / 2 and the error is bounded
 * by rtt / 2. Of the recent samples we trust the one with the smallest RTT: it
 * had the least queueing, so the tightest error bound.
 */
export interface ClockSample {
  offsetMs: number;
  rttMs: number;
}

export class ClockSync {
  private samples: ClockSample[] = [];
  private discardOnNextSample = false;

  constructor(private readonly windowSize = 8) {}

  addSample(t0: number, serverTime: number, t1: number): ClockSample | null {
    const rtt = t1 - t0;
    if (!(rtt >= 0) || rtt > 10_000) return null; // clock went backwards or stale reply
    const sample = { offsetMs: serverTime - (t0 + t1) / 2, rttMs: rtt };
    if (this.discardOnNextSample) {
      this.samples = [];
      this.discardOnNextSample = false;
    }
    this.samples.push(sample);
    if (this.samples.length > this.windowSize) this.samples.shift();
    return sample;
  }

  get synced(): boolean {
    return this.samples.length > 0;
  }

  /** Best estimate (min-RTT sample); 0 before the first sample. */
  get best(): ClockSample {
    if (this.samples.length === 0) return { offsetMs: 0, rttMs: Number.NaN };
    return this.samples.reduce((a, b) => (b.rttMs < a.rttMs ? b : a));
  }

  get offsetMs(): number {
    return this.best.offsetMs;
  }

  get latestRttMs(): number | null {
    return this.samples.at(-1)?.rttMs ?? null;
  }

  /**
   * After reconnecting (possibly to a different server instance) old samples
   * describe the old path. Drop them, but only once a new sample exists: an
   * empty window would mean offset 0, and every Display would jump.
   */
  startFresh(): void {
    this.discardOnNextSample = this.samples.length > 0;
  }
}

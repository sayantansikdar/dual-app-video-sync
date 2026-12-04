import { describe, expect, it } from 'vitest';
import { ClockSync } from '../shared/clock.js';
import { decide, median, SYNC, updateSeekLatency, updateStartLatency, type DecisionInput } from '../shared/sync.js';
import { mergeDisplay } from '../src/lib/mergeDisplay.js';
import type { DisplayStatus } from '../shared/protocol.js';

const input = (over: Partial<DecisionInput>): DecisionInput => ({
  driftMs: 0,
  expectedMs: 10_000,
  playing: true,
  correcting: false,
  now: 100_000,
  lastSeekAt: 0,
  seekLatencyMs: 120,
  durationMs: 60_000,
  ...over,
});

describe('decide (drift correction policy)', () => {
  it('ignores drift inside the deadband', () => {
    expect(decide(input({ driftMs: 25 }))).toEqual({ kind: 'none', rate: 1 });
    expect(decide(input({ driftMs: -39 }))).toEqual({ kind: 'none', rate: 1 });
  });

  it('slows down when ahead and speeds up when behind', () => {
    const ahead = decide(input({ driftMs: 100 }));
    const behind = decide(input({ driftMs: -100 }));
    expect(ahead).toEqual({ kind: 'rate', rate: 0.95 });
    expect(behind).toEqual({ kind: 'rate', rate: 1.05 });
  });

  it('caps the rate change', () => {
    expect(decide(input({ driftMs: 600 }))).toEqual({ kind: 'rate', rate: 1 - SYNC.MAX_RATE_DELTA });
  });

  it('uses hysteresis: keeps correcting down to the exit threshold', () => {
    expect(decide(input({ driftMs: 25, correcting: true })).kind).toBe('rate');
    expect(decide(input({ driftMs: 10, correcting: true })).kind).toBe('none');
  });

  it('hard-seeks past the threshold, aiming ahead by the seek latency', () => {
    expect(decide(input({ driftMs: -2000 }))).toEqual({ kind: 'seek', targetMs: 10_120 });
  });

  it('respects the seek cooldown', () => {
    const now = 100_000;
    expect(decide(input({ driftMs: 2000, now, lastSeekAt: now - 1000 })).kind).toBe('none');
    expect(decide(input({ driftMs: 2000, now, lastSeekAt: now - SYNC.SEEK_COOLDOWN_MS })).kind).toBe('seek');
  });

  it('never seeks past the end of the clip', () => {
    expect(decide(input({ driftMs: 5000, expectedMs: 59_990 }))).toEqual({ kind: 'seek', targetMs: 60_000 });
  });

  it('when paused, snaps to the exact frame without cooldown or latency', () => {
    expect(decide(input({ playing: false, driftMs: 300, lastSeekAt: 99_999 }))).toEqual({ kind: 'seek', targetMs: 10_000 });
    expect(decide(input({ playing: false, driftMs: 20 })).kind).toBe('seek');
    expect(decide(input({ playing: false, driftMs: 8 })).kind).toBe('none');
  });
});

describe('updateSeekLatency', () => {
  it('moves toward the observed lag and stays bounded', () => {
    expect(updateSeekLatency(100, 100)).toBeCloseTo(140);
    expect(updateSeekLatency(100, -100)).toBeCloseTo(60);
    expect(updateSeekLatency(1400, 5000)).toBe(SYNC.MAX_SEEK_LATENCY_MS);
    expect(updateSeekLatency(10, -5000)).toBe(0);
  });
});

describe('updateStartLatency', () => {
  it('learns from late and early starts within bounds', () => {
    expect(updateStartLatency(40, 50)).toBe(65);
    expect(updateStartLatency(40, -20)).toBe(30);
    expect(updateStartLatency(200, 400)).toBe(SYNC.MAX_START_LATENCY_MS);
    expect(updateStartLatency(5, -100)).toBe(0);
  });
});

describe('median', () => {
  it('rejects a single outlier', () => {
    expect(median([10, 500, 12])).toBe(12);
    expect(median([4, 8])).toBe(6);
    expect(median([])).toBe(0);
  });
});

describe('ClockSync', () => {
  it('computes offset from the minimum-RTT sample', () => {
    const c = new ClockSync();
    c.addSample(1000, 6050, 1100); // rtt 100, offset 5000
    c.addSample(2000, 7010, 2020); // rtt 20,  offset 5000
    c.addSample(3000, 8300, 3400); // rtt 400, offset 5100 (queued, less trustworthy)
    expect(c.best).toEqual({ offsetMs: 5000, rttMs: 20 });
  });

  it('discards impossible samples', () => {
    const c = new ClockSync();
    expect(c.addSample(1000, 5000, 900)).toBeNull();
    expect(c.synced).toBe(false);
    expect(c.offsetMs).toBe(0);
  });

  it('startFresh keeps the old estimate until a new sample arrives', () => {
    const c = new ClockSync();
    c.addSample(0, 1000, 10); // offset 995, rtt 10
    c.startFresh();
    expect(c.offsetMs).toBe(995);
    c.addSample(100, 3100, 300); // rtt 200, offset 2900
    expect(c.offsetMs).toBe(2900); // the old, lower-RTT sample is gone
  });
});

describe('mergeDisplay', () => {
  const status = (over: Partial<DisplayStatus>): DisplayStatus => ({
    clientId: 'd-1',
    connId: 'c1',
    connected: true,
    connectedAt: 1000,
    lastSeen: 1000,
    disconnectedAt: null,
    browser: 'Chrome',
    report: null,
    driftMs: null,
    ...over,
  });

  it('takes newer reports and ignores older ones from the same connection', () => {
    const cur = status({ lastSeen: 2000 });
    expect(mergeDisplay(cur, status({ lastSeen: 3000 }))?.lastSeen).toBe(3000);
    expect(mergeDisplay(cur, status({ lastSeen: 1500 }))).toBeUndefined();
  });

  it('a disconnect is final for that connection', () => {
    const gone = status({ connected: false, disconnectedAt: 2500 });
    expect(mergeDisplay(status({}), gone)).toBe(gone);
    expect(mergeDisplay(gone, status({ lastSeen: 9999 }))).toBeUndefined();
  });

  it('a newer connection replaces an older one, never the reverse', () => {
    const oldConn = status({ connId: 'c1', connectedAt: 1000 });
    const newConn = status({ connId: 'c2', connectedAt: 5000 });
    expect(mergeDisplay(oldConn, newConn)).toBe(newConn);
    expect(mergeDisplay(newConn, { ...oldConn, connected: false })).toBeUndefined();
  });
});

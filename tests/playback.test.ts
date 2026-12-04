import { describe, expect, it } from 'vitest';
import {
  applyCommand,
  CommandError,
  expectedPosition,
  initialState,
  isEnded,
  isNewerState,
  isPendingStart,
  PLAY_LEAD_MS,
  type PlaybackState,
} from '../shared/playback.js';

const T0 = 1_700_000_000_000;
const base = (): PlaybackState => initialState(T0, 'epoch-a'); // sync-pattern, 60 s, paused at 0

describe('expectedPosition', () => {
  it('stays fixed while paused', () => {
    const s = { ...base(), positionMs: 12_000 };
    expect(expectedPosition(s, T0)).toBe(12_000);
    expect(expectedPosition(s, T0 + 999_999)).toBe(12_000);
  });

  it('advances in real time while playing', () => {
    const s: PlaybackState = { ...base(), status: 'playing', positionMs: 5_000, anchorServerTime: T0 };
    expect(expectedPosition(s, T0 + 2_500)).toBe(7_500);
  });

  it('holds at the anchor position before a scheduled start', () => {
    const s: PlaybackState = { ...base(), status: 'playing', positionMs: 5_000, anchorServerTime: T0 + 300 };
    expect(expectedPosition(s, T0)).toBe(5_000);
    expect(isPendingStart(s, T0)).toBe(true);
    expect(isPendingStart(s, T0 + 300)).toBe(false);
  });

  it('clamps at the end of the clip and reports ended', () => {
    const s: PlaybackState = { ...base(), status: 'playing', positionMs: 59_000, anchorServerTime: T0 };
    expect(expectedPosition(s, T0 + 5_000)).toBe(60_000);
    expect(isEnded(s, T0 + 5_000)).toBe(true);
    expect(isEnded(s, T0 + 500)).toBe(false);
  });
});

describe('applyCommand', () => {
  it('play schedules the start PLAY_LEAD_MS ahead and bumps the version', () => {
    const next = applyCommand(base(), { action: 'play' }, T0 + 1000, 'ctl');
    expect(next).toMatchObject({ status: 'playing', positionMs: 0, anchorServerTime: T0 + 1000 + PLAY_LEAD_MS, version: 1, updatedBy: 'ctl' });
  });

  it('play while already playing is a no-op (same object, no version bump)', () => {
    const playing = applyCommand(base(), { action: 'play' }, T0);
    expect(applyCommand(playing, { action: 'play' }, T0 + 100)).toBe(playing);
  });

  it('play on an ended clip restarts it from 0', () => {
    const s: PlaybackState = { ...base(), status: 'playing', positionMs: 59_000, anchorServerTime: T0, version: 4 };
    const next = applyCommand(s, { action: 'play' }, T0 + 10_000);
    expect(next.positionMs).toBe(0);
    expect(next.version).toBe(5);
  });

  it('pause captures the expected position at the moment of the command', () => {
    const playing: PlaybackState = { ...base(), status: 'playing', positionMs: 1_000, anchorServerTime: T0 };
    const paused = applyCommand(playing, { action: 'pause' }, T0 + 4_250);
    expect(paused).toMatchObject({ status: 'paused', positionMs: 5_250 });
    expect(expectedPosition(paused, T0 + 60_000)).toBe(5_250);
  });

  it('pause during the start lead keeps the cued position', () => {
    const playing = applyCommand({ ...base(), positionMs: 8_000 }, { action: 'play' }, T0);
    const paused = applyCommand(playing, { action: 'pause' }, T0 + 100);
    expect(paused.positionMs).toBe(8_000);
  });

  it('seek clamps to the clip and keeps play/pause status', () => {
    const paused = applyCommand(base(), { action: 'seek', positionMs: 90_000 }, T0);
    expect(paused).toMatchObject({ status: 'paused', positionMs: 60_000 });
    const playing = applyCommand(applyCommand(base(), { action: 'play' }, T0), { action: 'seek', positionMs: -50 }, T0 + 2000);
    expect(playing).toMatchObject({ status: 'playing', positionMs: 0, anchorServerTime: T0 + 2000 + PLAY_LEAD_MS });
  });

  it('restart plays from the beginning', () => {
    const s = { ...base(), positionMs: 30_000 };
    expect(applyCommand(s, { action: 'restart' }, T0)).toMatchObject({ status: 'playing', positionMs: 0 });
  });

  it('load cues the new clip paused at 0', () => {
    const playing = applyCommand(base(), { action: 'play' }, T0);
    expect(applyCommand(playing, { action: 'load', videoId: 'color-bars' }, T0 + 5_000)).toMatchObject({
      videoId: 'color-bars',
      status: 'paused',
      positionMs: 0,
    });
  });

  it('rejects unknown videos and malformed seeks', () => {
    expect(() => applyCommand(base(), { action: 'load', videoId: 'nope' }, T0)).toThrow(CommandError);
    expect(() => applyCommand(base(), { action: 'seek', positionMs: Number.NaN }, T0)).toThrow(CommandError);
    expect(() => applyCommand(base(), { action: 'seek' }, T0)).toThrow(CommandError);
  });
});

describe('isNewerState', () => {
  it('orders by version within an epoch', () => {
    const a = base();
    const b = { ...a, version: 2 };
    expect(isNewerState(b, a)).toBe(true);
    expect(isNewerState(a, b)).toBe(false);
    expect(isNewerState(a, a)).toBe(false);
  });

  it('accepts a newer epoch even with a lower version (store was reset)', () => {
    const old = { ...base(), version: 40, updatedAt: T0 };
    const fresh = { ...initialState(T0 + 1000, 'epoch-b'), version: 0 };
    expect(isNewerState(fresh, old)).toBe(true);
    expect(isNewerState(old, fresh)).toBe(false);
  });
});

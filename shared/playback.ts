import { DEFAULT_VIDEO, getBuiltinVideo, type VideoInfo } from './videos.js';

/**
 * The authoritative playback state.
 *
 * Position is stored as an anchor, not as a number that has to be ticked:
 * "at server time `anchorServerTime` the video was (or will be) at `positionMs`".
 * Anyone holding this object and a synchronised clock can compute the expected
 * position at any instant, with no further messages:
 *
 *   paused:   expected = positionMs
 *   playing:  expected = positionMs + max(0, now - anchorServerTime) * rate
 *
 * clamped to [0, duration]. Before the anchor (the start lead, see PLAY_LEAD_MS)
 * the expected position holds at positionMs, so every Display can be parked on
 * the right frame and start together at the anchor instant.
 */
export interface PlaybackState {
  videoId: string;
  /**
   * The selected video, embedded so the state is self-contained: clients
   * compute the expected position (which needs the duration) and load the
   * source without consulting a catalog, and uploaded videos work like
   * built-in ones.
   */
  video: VideoInfo;
  status: 'playing' | 'paused';
  positionMs: number;
  anchorServerTime: number;
  rate: number;
  /** Monotonic sequence number; bumped by exactly one per accepted command. */
  version: number;
  /**
   * Identifies one lifetime of the stored state. If storage is wiped, version
   * restarts at 0; a new epoch tells clients to accept it instead of ignoring it
   * as "older" than what they hold.
   */
  epoch: string;
  updatedAt: number;
  lastAction: CommandAction | 'init';
  updatedBy: string | null;
}

export type CommandAction = 'load' | 'play' | 'pause' | 'seek' | 'restart';

export interface Command {
  action: CommandAction;
  videoId?: string;
  positionMs?: number;
}

/**
 * Play/seek-while-playing/restart are scheduled this far in the future. The
 * command reaches every Display before the anchor, so they all pre-seek, wait
 * on the same frame and start at the same server instant instead of each one
 * starting "whenever the message arrived" and then having to catch up.
 * It must comfortably exceed one-way latency + seek time; 350 ms covers typical
 * networks while still feeling immediate when you press Play.
 */
export const PLAY_LEAD_MS = 350;

export function initialState(now: number, epoch: string = crypto.randomUUID()): PlaybackState {
  return {
    epoch,
    videoId: DEFAULT_VIDEO.id,
    video: DEFAULT_VIDEO,
    status: 'paused',
    positionMs: 0,
    anchorServerTime: now,
    rate: 1,
    version: 0,
    updatedAt: now,
    lastAction: 'init',
    updatedBy: null,
  };
}

/**
 * The state's video. States written before `video` existed only carry an ID,
 * so fall back to the built-in catalog rather than break mid-upgrade.
 */
export function stateVideo(state: Pick<PlaybackState, 'videoId'> & { video?: VideoInfo }): VideoInfo | undefined {
  return state.video ?? getBuiltinVideo(state.videoId);
}

export function durationOf(state: Pick<PlaybackState, 'videoId'> & { video?: VideoInfo }): number {
  return stateVideo(state)?.durationMs ?? Number.POSITIVE_INFINITY;
}

/** Resolves a video ID for the `load` command (built-ins plus, on the server, uploads). */
export type VideoLookup = (id: string) => VideoInfo | undefined;

export function clampPosition(ms: number, durationMs: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.min(Math.max(ms, 0), durationMs);
}

export function expectedPosition(state: PlaybackState, serverNow: number): number {
  const duration = durationOf(state);
  if (state.status === 'paused') return clampPosition(state.positionMs, duration);
  const elapsed = Math.max(0, serverNow - state.anchorServerTime);
  return clampPosition(state.positionMs + elapsed * state.rate, duration);
}

/** True while a play has been scheduled but its anchor has not been reached. */
export function isPendingStart(state: PlaybackState, serverNow: number): boolean {
  return state.status === 'playing' && serverNow < state.anchorServerTime;
}

export function isEnded(state: PlaybackState, serverNow: number): boolean {
  return state.status === 'playing' && expectedPosition(state, serverNow) >= durationOf(state);
}

/** Ordering rule used by the server cache and every client. */
export function isNewerState(next: PlaybackState, current: PlaybackState | null): boolean {
  if (!current) return true;
  if (next.epoch !== current.epoch) return next.updatedAt >= current.updatedAt;
  return next.version > current.version;
}

export class CommandError extends Error {}

/**
 * Pure state transition. The server calls this inside a compare-and-set loop,
 * so it must be deterministic given (state, command, now).
 */
export function applyCommand(
  state: PlaybackState,
  command: Command,
  now: number,
  by: string | null = null,
  lookup: VideoLookup = getBuiltinVideo,
): PlaybackState {
  const base = { ...state, version: state.version + 1, updatedAt: now, lastAction: command.action, updatedBy: by };
  const current = expectedPosition(state, now);
  const duration = durationOf(state);

  switch (command.action) {
    case 'load': {
      const video = typeof command.videoId === 'string' ? lookup(command.videoId) : undefined;
      if (!video) throw new CommandError(`Unknown video "${command.videoId}"`);
      // A new selection is cued, paused on its first frame, so Displays can
      // load and buffer before anyone presses Play.
      return { ...base, videoId: video.id, video, status: 'paused', positionMs: 0, anchorServerTime: now };
    }
    case 'play': {
      if (state.status === 'playing' && !isEnded(state, now)) return state; // idempotent: no version bump
      // Pressing Play on a finished clip starts it again, like any player.
      const from = current >= duration ? 0 : current;
      return { ...base, status: 'playing', positionMs: from, anchorServerTime: now + PLAY_LEAD_MS };
    }
    case 'pause': {
      if (state.status === 'paused') return state;
      return { ...base, status: 'paused', positionMs: current, anchorServerTime: now };
    }
    case 'seek': {
      if (typeof command.positionMs !== 'number' || !Number.isFinite(command.positionMs)) {
        throw new CommandError('Seek needs a numeric positionMs');
      }
      const target = clampPosition(command.positionMs, duration);
      return state.status === 'playing'
        ? { ...base, positionMs: target, anchorServerTime: now + PLAY_LEAD_MS }
        : { ...base, positionMs: target, anchorServerTime: now };
    }
    case 'restart':
      return { ...base, status: 'playing', positionMs: 0, anchorServerTime: now + PLAY_LEAD_MS };
    default:
      throw new CommandError(`Unknown action "${(command as Command).action}"`);
  }
}

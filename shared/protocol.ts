import type { Command, PlaybackState } from './playback.js';
import type { VideoInfo } from './videos.js';

export type Role = 'controller' | 'display';

/** What a Display's <video> element is doing, as observed locally. */
export type PlayerState = 'playing' | 'paused' | 'loading' | 'ended' | 'blocked' | 'error';

export type CorrectionKind = 'seek' | 'rate' | 'none';

/** Sent by each Display at 1 Hz and immediately after notable events. */
export interface DisplayReport {
  videoId: string | null;
  /** Highest state version this Display has applied. */
  appliedVersion: number;
  playerState: PlayerState;
  positionMs: number;
  /** Server-clock time at which positionMs was sampled (local clock + offset). */
  sampledAt: number;
  playbackRate: number;
  /** Drift as the Display itself measured it; the server recomputes its own. */
  localDriftMs: number | null;
  seekCount: number;
  rateCorrectionMs: number;
  lastCorrection: { kind: CorrectionKind; atServerTime: number; driftMs: number } | null;
  clockOffsetMs: number;
  rttMs: number | null;
  muted: boolean;
  visible: boolean;
  error: string | null;
}

/** Server's view of a Display: its latest report plus connection metadata. */
export interface DisplayStatus {
  clientId: string;
  connId: string;
  connected: boolean;
  connectedAt: number;
  lastSeen: number;
  disconnectedAt: number | null;
  /** Browser family, e.g. "Chrome". The full user agent is not stored or shared. */
  browser: string;
  report: DisplayReport | null;
  /** reportedPosition - expectedPosition(authoritativeState, sampledAt). */
  driftMs: number | null;
}

export type ClientMessage =
  | { type: 'hello'; role: Role; clientId: string; userAgent?: string }
  | { type: 'ping'; t0: number }
  | { type: 'command'; commandId: string; command: Command }
  | { type: 'report'; report: DisplayReport }
  | { type: 'resync'; clientId: string }
  | { type: 'identify'; clientId: string }
  | { type: 'forget'; clientId: string };

export type ServerMessage =
  | {
      type: 'welcome';
      connId: string;
      serverTime: number;
      state: PlaybackState;
      displays: DisplayStatus[];
      /** Built-in clips plus uploads (controllers only; empty for displays). */
      videos: VideoInfo[];
      storeMode: StoreMode;
    }
  | { type: 'catalog'; videos: VideoInfo[] }
  | { type: 'pong'; t0: number; serverTime: number }
  | { type: 'state'; state: PlaybackState }
  | { type: 'ack'; commandId: string; ok: true; version: number }
  | { type: 'ack'; commandId: string; ok: false; error: string }
  | { type: 'display'; status: DisplayStatus }
  | { type: 'display-removed'; clientId: string }
  | { type: 'resync' }
  | { type: 'identify' }
  | { type: 'error'; error: string };

export type StoreMode = 'redis' | 'memory';

/** Close code a Display receives when the same client ID connects elsewhere. */
export const CLOSE_REPLACED = 4001;
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const WS_PATH = '/api/ws';

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export function isValidClientId(id: unknown): id is string {
  return typeof id === 'string' && CLIENT_ID_RE.test(id);
}

export function browserName(ua: string): string {
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return ua ? 'Other' : 'Unknown';
}

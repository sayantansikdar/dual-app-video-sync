import type { Command, CommandAction } from './playback.js';
import type { ClientMessage, CorrectionKind, DisplayReport, PlayerState, Role } from './protocol.js';
import { UPLOAD_LIMITS } from './videos.js';

/**
 * Strict schemas for everything a client can send. A message must have exactly
 * the allowed keys with the right types, lengths and ranges, or it is rejected
 * as a whole. Nothing is coerced or "cleaned up": the server only ever works
 * with objects these functions built, never with the raw parsed JSON.
 */

type Obj = Record<string, unknown>;

const CLIENT_ID = /^[A-Za-z0-9_-]{1,40}$/;
const VIDEO_ID = /^[a-z0-9-]{1,40}$/;
const COMMAND_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const ROLES: readonly Role[] = ['controller', 'display'];
const ACTIONS: readonly CommandAction[] = ['load', 'play', 'pause', 'seek', 'restart'];
const PLAYER_STATES: readonly PlayerState[] = ['playing', 'paused', 'loading', 'ended', 'blocked', 'error'];
const CORRECTIONS: readonly CorrectionKind[] = ['seek', 'rate', 'none'];
const MAX_POSITION_MS = UPLOAD_LIMITS.MAX_DURATION_MS;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Exactly these keys: required ones present, nothing unknown. */
function hasShape(o: Obj, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(o);
  return required.every((k) => k in o) && keys.every((k) => required.includes(k) || optional.includes(k));
}

const num = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const int = (v: unknown, min: number, max: number): v is number => num(v, min, max) && Number.isInteger(v);
const str = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T => typeof v === 'string' && list.includes(v as T);

export function isValidVideoId(v: unknown): v is string {
  return str(v, VIDEO_ID);
}

export function parseCommand(v: unknown): Command | null {
  if (!isObj(v) || !oneOf(v.action, ACTIONS)) return null;
  switch (v.action) {
    case 'load':
      return hasShape(v, ['action', 'videoId']) && isValidVideoId(v.videoId) ? { action: 'load', videoId: v.videoId } : null;
    case 'seek':
      return hasShape(v, ['action', 'positionMs']) && num(v.positionMs, 0, MAX_POSITION_MS)
        ? { action: 'seek', positionMs: v.positionMs }
        : null;
    default:
      return hasShape(v, ['action']) ? { action: v.action } : null;
  }
}

export function parseReport(v: unknown): DisplayReport | null {
  if (!isObj(v)) return null;
  const keys = [
    'videoId', 'appliedVersion', 'playerState', 'positionMs', 'sampledAt', 'playbackRate', 'localDriftMs',
    'seekCount', 'rateCorrectionMs', 'lastCorrection', 'clockOffsetMs', 'rttMs', 'muted', 'visible', 'error',
  ];
  if (!hasShape(v, keys)) return null;
  const lc = v.lastCorrection;
  const lastCorrection =
    lc === null
      ? null
      : isObj(lc) && hasShape(lc, ['kind', 'atServerTime', 'driftMs']) && oneOf(lc.kind, CORRECTIONS) &&
          num(lc.atServerTime, 0, 1e14) && num(lc.driftMs, -MAX_POSITION_MS, MAX_POSITION_MS)
        ? { kind: lc.kind, atServerTime: lc.atServerTime, driftMs: lc.driftMs }
        : undefined;
  const ok =
    (v.videoId === null || isValidVideoId(v.videoId)) &&
    int(v.appliedVersion, -1, Number.MAX_SAFE_INTEGER) &&
    oneOf(v.playerState, PLAYER_STATES) &&
    num(v.positionMs, 0, MAX_POSITION_MS) &&
    num(v.sampledAt, 0, 1e14) &&
    num(v.playbackRate, 0.0625, 16) &&
    (v.localDriftMs === null || num(v.localDriftMs, -MAX_POSITION_MS, MAX_POSITION_MS)) &&
    int(v.seekCount, 0, 1e9) &&
    num(v.rateCorrectionMs, 0, 1e12) &&
    lastCorrection !== undefined &&
    num(v.clockOffsetMs, -1e12, 1e12) &&
    (v.rttMs === null || num(v.rttMs, 0, 600_000)) &&
    typeof v.muted === 'boolean' &&
    typeof v.visible === 'boolean' &&
    (v.error === null || (typeof v.error === 'string' && v.error.length <= 200));
  if (!ok) return null;
  return {
    videoId: v.videoId as string | null,
    appliedVersion: v.appliedVersion as number,
    playerState: v.playerState as PlayerState,
    positionMs: v.positionMs as number,
    sampledAt: v.sampledAt as number,
    playbackRate: v.playbackRate as number,
    localDriftMs: v.localDriftMs as number | null,
    seekCount: v.seekCount as number,
    rateCorrectionMs: v.rateCorrectionMs as number,
    lastCorrection,
    clockOffsetMs: v.clockOffsetMs as number,
    rttMs: v.rttMs as number | null,
    muted: v.muted as boolean,
    visible: v.visible as boolean,
    error: v.error as string | null,
  };
}

/** Parses one WebSocket frame's JSON into a ClientMessage, or null if it does not match exactly. */
export function parseClientMessage(v: unknown): ClientMessage | null {
  if (!isObj(v) || typeof v.type !== 'string') return null;
  switch (v.type) {
    case 'hello':
      if (!hasShape(v, ['type', 'role', 'clientId'], ['userAgent'])) return null;
      if (!oneOf(v.role, ROLES) || !str(v.clientId, CLIENT_ID)) return null;
      if (v.userAgent !== undefined && !(typeof v.userAgent === 'string' && v.userAgent.length <= 512)) return null;
      return { type: 'hello', role: v.role, clientId: v.clientId, ...(v.userAgent !== undefined ? { userAgent: v.userAgent as string } : {}) };
    case 'ping':
      return hasShape(v, ['type', 't0']) && num(v.t0, 0, 1e14) ? { type: 'ping', t0: v.t0 } : null;
    case 'command': {
      if (!hasShape(v, ['type', 'commandId', 'command']) || !str(v.commandId, COMMAND_ID)) return null;
      const command = parseCommand(v.command);
      return command ? { type: 'command', commandId: v.commandId, command } : null;
    }
    case 'report': {
      if (!hasShape(v, ['type', 'report'])) return null;
      const report = parseReport(v.report);
      return report ? { type: 'report', report } : null;
    }
    case 'resync':
    case 'identify':
    case 'forget':
      return hasShape(v, ['type', 'clientId']) && str(v.clientId, CLIENT_ID) ? { type: v.type, clientId: v.clientId } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- uploads

const UPLOAD_ID = /^u-[a-z0-9]{10}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export function isValidUploadId(v: unknown): v is string {
  return str(v, UPLOAD_ID);
}

/** Upload title: 1-80 characters, no control characters. Rejected, not cleaned. */
export function isValidTitle(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.trim().length > 0 &&
    v.length <= UPLOAD_LIMITS.MAX_TITLE_LENGTH &&
    v === v.trim() &&
    !CONTROL_CHARS.test(v)
  );
}

/** What a client should send as a title, derived from any file name. */
export function titleFromFileName(name: string): string {
  const cleaned = name
    .replace(/\.[^.]+$/, '')
    .replace(new RegExp(CONTROL_CHARS.source, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, UPLOAD_LIMITS.MAX_TITLE_LENGTH)
    .trim();
  return cleaned || 'Untitled video';
}

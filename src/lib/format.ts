import type { DisplayStatus } from '../../shared/protocol.js';
import { SYNC } from '../../shared/sync.js';

export const FPS = 30;

/** SMPTE-style HH:MM:SS:FF at the catalog's 30 fps. */
export function timecode(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '--:--:--:--';
  const totalFrames = Math.floor((Math.max(0, ms) / 1000) * FPS + 1e-6);
  const ff = totalFrames % FPS;
  const s = Math.floor(totalFrames / FPS);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}:${pad(ff)}`;
}

export function shortTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

export function signedMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const r = Math.round(ms);
  return `${r > 0 ? '+' : r < 0 ? '−' : '±'}${Math.abs(r)} ms`;
}

export type Severity = 'ok' | 'warn' | 'bad' | 'none';

/** Colour bands follow the correction policy: in deadband / rate-correcting / seek territory. */
export function driftSeverity(ms: number | null | undefined): Severity {
  if (ms == null || !Number.isFinite(ms)) return 'none';
  const a = Math.abs(ms);
  if (a < SYNC.DEADBAND_ENTER_MS) return 'ok';
  if (a < SYNC.HARD_SEEK_MS) return 'warn';
  return 'bad';
}

export type Liveness = 'online' | 'stale' | 'offline';

export function liveness(d: DisplayStatus, serverNow: number): Liveness {
  if (!d.connected) return 'offline';
  return serverNow - d.lastSeen > 4_000 ? 'stale' : 'online';
}

export function ago(ms: number): string {
  if (ms < 1500) return 'just now';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

export function browserName(ua: string): string {
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return ua ? 'Browser' : '—';
}

function pad(n: number) {
  return String(n).padStart(2, '0');
}

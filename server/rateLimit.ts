import type { IncomingMessage } from 'node:http';

/**
 * Token-bucket rate limiting. Each limit is "N per S seconds": a bucket holds
 * up to N tokens (the burst) and refills continuously at N/S per second.
 *
 * Every threshold is configurable through an environment variable (format
 * "N/S", e.g. RATE_UPLOAD=8/600); the defaults below are tuned so normal use
 * never comes close, while scripted abuse is cut off quickly.
 *
 * Repeat offenders are slowed down progressively rather than locked out: each
 * request made while limited doubles a penalty delay (capped), which resets
 * once the client backs off. A real user who briefly bursts recovers within
 * seconds; a script hammering the endpoint stays throttled.
 */
export interface Limit {
  capacity: number;
  refillPerMs: number;
}

export const LIMIT_DEFAULTS = {
  /** POST /api/videos per IP: large bodies, so the strictest. */
  RATE_UPLOAD: '8/600',
  /** Poster upload and delete per IP. */
  RATE_MUTATE: '60/60',
  /** JSON reads (/api/state, /api/videos, /api/health) per IP. */
  RATE_READ: '120/60',
  /** Media range requests per IP; a playing <video> issues many. */
  RATE_MEDIA: '1200/60',
  /** New WebSocket connections per IP (reconnects included). */
  RATE_WS_CONNECT: '40/60',
  /** Messages per WebSocket connection (reports, pings, everything). */
  RATE_WS_MESSAGE: '60/10',
  /** Playback commands per controller connection. */
  RATE_WS_COMMAND: '40/10',
} as const;

export type LimitName = keyof typeof LIMIT_DEFAULTS;

export function parseLimit(spec: string): Limit | null {
  const m = /^\s*(\d+)\s*\/\s*(\d+(?:\.\d+)?)\s*$/.exec(spec);
  if (!m) return null;
  const n = Number(m[1]);
  const seconds = Number(m[2]);
  if (n < 1 || seconds <= 0) return null;
  return { capacity: n, refillPerMs: n / (seconds * 1000) };
}

export function limitFromEnv(name: LimitName, env: NodeJS.ProcessEnv = process.env): Limit {
  const configured = env[name];
  if (configured) {
    const parsed = parseLimit(configured);
    if (parsed) return parsed;
    console.warn(`[rate-limit] ignoring invalid ${name}="${configured}", expected "N/seconds"`);
  }
  return parseLimit(LIMIT_DEFAULTS[name])!;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
  /** Penalty while limited; doubles on each limited request, resets after recovery. */
  penaltyMs: number;
  blockedUntil: number;
}

export interface Decision {
  ok: boolean;
  /** When to retry, for Retry-After. */
  retryAfterMs: number;
}

const MAX_PENALTY_MS = 5 * 60_000;
const BASE_PENALTY_MS = 1000;

export class RateLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(
    readonly limit: Limit,
    private readonly now: () => number = Date.now,
    private readonly backoff = true,
  ) {}

  take(key: string, cost = 1): Decision {
    const now = this.now();
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.limit.capacity, updatedAt: now, penaltyMs: 0, blockedUntil: 0 };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(this.limit.capacity, b.tokens + (now - b.updatedAt) * this.limit.refillPerMs);
    b.updatedAt = now;

    if (now < b.blockedUntil) {
      if (this.backoff) {
        // Still hammering while blocked: double the penalty.
        b.penaltyMs = Math.min(MAX_PENALTY_MS, Math.max(BASE_PENALTY_MS, b.penaltyMs * 2));
        b.blockedUntil = now + b.penaltyMs;
      }
      return { ok: false, retryAfterMs: b.blockedUntil - now };
    }
    if (b.tokens >= cost) {
      b.tokens -= cost;
      if (b.tokens >= this.limit.capacity / 2) b.penaltyMs = 0; // well-behaved again
      return { ok: true, retryAfterMs: 0 };
    }
    const untilToken = Math.ceil((cost - b.tokens) / this.limit.refillPerMs);
    if (this.backoff) {
      b.penaltyMs = Math.min(MAX_PENALTY_MS, Math.max(BASE_PENALTY_MS, b.penaltyMs * 2));
      b.blockedUntil = now + Math.max(untilToken, b.penaltyMs);
      return { ok: false, retryAfterMs: b.blockedUntil - now };
    }
    return { ok: false, retryAfterMs: untilToken };
  }

  /** Drops idle, fully refilled buckets so memory stays bounded. */
  sweep() {
    const now = this.now();
    for (const [key, b] of this.buckets) {
      const refilled = b.tokens + (now - b.updatedAt) * this.limit.refillPerMs >= this.limit.capacity;
      if (refilled && now >= b.blockedUntil) this.buckets.delete(key);
    }
  }

  get size() {
    return this.buckets.size;
  }
}

/**
 * The client's IP. Behind a proxy the socket address is the proxy's, so a
 * header is needed, but any header a client can set is spoofable. Only the
 * header named in CLIENT_IP_HEADER is trusted, and only because the platform's
 * edge overwrites it (on Render, behind Cloudflare: cf-connecting-ip).
 * Without that setting, the socket address is used.
 */
export function clientIp(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const header = env.CLIENT_IP_HEADER?.toLowerCase().trim();
  if (header) {
    const raw = req.headers[header];
    const value = (Array.isArray(raw) ? raw[0] : raw)?.split(',')[0]?.trim();
    if (value && value.length <= 64) return value;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Where this request's client IP came from, for /api/health: tells an operator
 * whether CLIENT_IP_HEADER actually arrives (without exposing any address).
 */
export function clientIpSource(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): string {
  const header = env.CLIENT_IP_HEADER?.toLowerCase().trim();
  if (!header) return 'socket';
  return req.headers[header] ? `header:${header}` : `socket (header ${header} missing)`;
}

/** All limiters used by the server, built from the environment once. */
export class Limits {
  readonly upload = new RateLimiter(limitFromEnv('RATE_UPLOAD'));
  readonly mutate = new RateLimiter(limitFromEnv('RATE_MUTATE'));
  readonly read = new RateLimiter(limitFromEnv('RATE_READ'));
  readonly media = new RateLimiter(limitFromEnv('RATE_MEDIA'), Date.now, false);
  readonly wsConnect = new RateLimiter(limitFromEnv('RATE_WS_CONNECT'));
  private timer: NodeJS.Timeout;

  constructor() {
    this.timer = setInterval(() => {
      for (const l of [this.upload, this.mutate, this.read, this.media, this.wsConnect]) l.sweep();
    }, 60_000);
    this.timer.unref();
  }

  /** Per-connection limiters (not keyed by IP: one per socket). */
  static forConnection() {
    return {
      messages: new RateLimiter(limitFromEnv('RATE_WS_MESSAGE'), Date.now, false),
      commands: new RateLimiter(limitFromEnv('RATE_WS_COMMAND'), Date.now, false),
    };
  }
}

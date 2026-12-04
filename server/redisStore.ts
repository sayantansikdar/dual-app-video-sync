import { Redis } from 'ioredis';
import type { PlaybackState } from '../shared/playback.js';
import type { DisplayStatus } from '../shared/protocol.js';
import type { BusEvent, Store } from './store.js';

/** Display records expire if nothing touches them for this long. */
const DISPLAY_TTL_S = 6 * 60 * 60;

// Both scripts compare a plain string field, so no cjson is needed and they run
// on any Redis-compatible server.
const CAS_STATE = `
local cur = redis.call('HGET', KEYS[1], 'version')
if cur == ARGV[1] then
  redis.call('HSET', KEYS[1], 'version', ARGV[2], 'json', ARGV[3])
  return 1
end
return 0`;

const CREATE_STATE = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('HSET', KEYS[1], 'version', ARGV[1], 'json', ARGV[2])
  return 1
end
return 0`;

const MARK_DISCONNECTED = `
if redis.call('HGET', KEYS[1], 'connId') == ARGV[1] then
  redis.call('HSET', KEYS[1], 'connected', '0', 'disconnectedAt', ARGV[2])
  return 1
end
return 0`;

/**
 * Redis-backed store for multi-instance deployments (Vercel Functions give no
 * guarantee that two WebSocket connections land on the same instance).
 *
 *   {prefix}state            hash  version, json            authoritative state
 *   {prefix}displays         set   client IDs
 *   {prefix}display:{id}     hash  connId, connected, disconnectedAt, json
 *   {prefix}bus              pub/sub channel for BusEvents
 */
export class RedisStore implements Store {
  readonly mode = 'redis' as const;
  private readonly cmd: Redis;
  private sub: Redis | null = null;
  private handlers = new Set<(e: BusEvent) => void>();

  constructor(url: string, private readonly prefix = 'vsync:') {
    this.cmd = new Redis(url, { maxRetriesPerRequest: 2, enableReadyCheck: true });
    this.cmd.on('error', (err) => console.error('[redis]', err.message));
  }

  private key(k: string) {
    return this.prefix + k;
  }

  async getState() {
    const json = await this.cmd.hget(this.key('state'), 'json');
    return json ? (JSON.parse(json) as PlaybackState) : null;
  }

  async createState(state: PlaybackState) {
    const ok = await this.cmd.eval(CREATE_STATE, 1, this.key('state'), String(state.version), JSON.stringify(state));
    return ok === 1;
  }

  async compareAndSetState(expectedVersion: number, next: PlaybackState) {
    const ok = await this.cmd.eval(
      CAS_STATE,
      1,
      this.key('state'),
      String(expectedVersion),
      String(next.version),
      JSON.stringify(next),
    );
    return ok === 1;
  }

  async saveDisplay(status: DisplayStatus) {
    const k = this.key(`display:${status.clientId}`);
    await this.cmd
      .multi()
      .hset(k, {
        connId: status.connId,
        connected: status.connected ? '1' : '0',
        disconnectedAt: status.disconnectedAt == null ? '' : String(status.disconnectedAt),
        json: JSON.stringify(status),
      })
      .expire(k, DISPLAY_TTL_S)
      .sadd(this.key('displays'), status.clientId)
      .exec();
  }

  async markDisconnected(clientId: string, connId: string, at: number) {
    const ok = await this.cmd.eval(MARK_DISCONNECTED, 1, this.key(`display:${clientId}`), connId, String(at));
    return ok === 1;
  }

  async listDisplays() {
    const ids = await this.cmd.smembers(this.key('displays'));
    if (ids.length === 0) return [];
    const pipe = this.cmd.pipeline();
    for (const id of ids) pipe.hgetall(this.key(`display:${id}`));
    const rows = (await pipe.exec()) ?? [];
    const out: DisplayStatus[] = [];
    const expired: string[] = [];
    rows.forEach(([err, row], i) => {
      const h = row as Record<string, string> | null;
      if (err || !h || !h.json) {
        expired.push(ids[i]);
        return;
      }
      const status = JSON.parse(h.json) as DisplayStatus;
      // connected/disconnectedAt can be updated by MARK_DISCONNECTED without
      // rewriting json, so the scalar fields win.
      status.connected = h.connected === '1';
      status.disconnectedAt = h.disconnectedAt ? Number(h.disconnectedAt) : null;
      out.push(status);
    });
    if (expired.length) await this.cmd.srem(this.key('displays'), ...expired);
    return out;
  }

  async removeDisplay(clientId: string) {
    await this.cmd
      .multi()
      .del(this.key(`display:${clientId}`))
      .srem(this.key('displays'), clientId)
      .exec();
  }

  async publish(event: BusEvent) {
    await this.cmd.publish(this.key('bus'), JSON.stringify(event));
  }

  subscribe(handler: (e: BusEvent) => void) {
    this.handlers.add(handler);
    if (!this.sub) {
      // A connection in subscriber mode cannot run other commands, hence a
      // dedicated one. ioredis re-subscribes automatically after reconnects.
      this.sub = this.cmd.duplicate();
      this.sub.on('error', (err) => console.error('[redis:sub]', err.message));
      this.sub.subscribe(this.key('bus')).catch((err) => console.error('[redis:sub] subscribe failed', err));
      this.sub.on('message', (_channel, raw) => {
        let event: BusEvent;
        try {
          event = JSON.parse(raw) as BusEvent;
        } catch {
          return;
        }
        for (const h of this.handlers) h(event);
      });
    }
    return () => this.handlers.delete(handler);
  }

  async close() {
    this.handlers.clear();
    await Promise.allSettled([this.cmd.quit(), this.sub?.quit()]);
  }
}

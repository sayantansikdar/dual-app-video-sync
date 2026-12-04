import { EventEmitter } from 'node:events';
import type { PlaybackState } from '../shared/playback.js';
import type { DisplayStatus, StoreMode } from '../shared/protocol.js';

/**
 * Cross-instance events. Every server instance publishes to and subscribes from
 * the same bus, including the instance that produced the event, so there is a
 * single delivery path to sockets regardless of which instance they hit.
 */
export type BusEvent =
  | { kind: 'state'; state: PlaybackState }
  | { kind: 'display'; status: DisplayStatus }
  | { kind: 'display-removed'; clientId: string }
  | { kind: 'replaced'; clientId: string; connId: string }
  | { kind: 'resync'; clientId: string }
  | { kind: 'identify'; clientId: string }
  | { kind: 'catalog' };

export interface Store {
  readonly mode: StoreMode;
  getState(): Promise<PlaybackState | null>;
  /** Writes `state` only if nothing is stored yet. Returns whether it wrote. */
  createState(state: PlaybackState): Promise<boolean>;
  /** Writes `next` only if the stored version still equals `expectedVersion`. */
  compareAndSetState(expectedVersion: number, next: PlaybackState): Promise<boolean>;
  saveDisplay(status: DisplayStatus): Promise<void>;
  /**
   * Marks a Display offline, but only if `connId` is still its current
   * connection. A Display that already reconnected elsewhere must not be marked
   * offline by the close event of its old socket.
   */
  markDisconnected(clientId: string, connId: string, at: number): Promise<boolean>;
  listDisplays(): Promise<DisplayStatus[]>;
  removeDisplay(clientId: string): Promise<void>;
  publish(event: BusEvent): Promise<void>;
  subscribe(handler: (event: BusEvent) => void): () => void;
  close(): Promise<void>;
}

export class MemoryStore implements Store {
  readonly mode = 'memory' as const;
  private state: PlaybackState | null = null;
  private displays = new Map<string, DisplayStatus>();
  private bus = new EventEmitter();

  async getState() {
    return this.state ? structuredClone(this.state) : null;
  }

  async createState(state: PlaybackState) {
    if (this.state) return false;
    this.state = structuredClone(state);
    return true;
  }

  async compareAndSetState(expectedVersion: number, next: PlaybackState) {
    if ((this.state?.version ?? -1) !== expectedVersion) return false;
    this.state = structuredClone(next);
    return true;
  }

  async saveDisplay(status: DisplayStatus) {
    this.displays.set(status.clientId, structuredClone(status));
  }

  async markDisconnected(clientId: string, connId: string, at: number) {
    const d = this.displays.get(clientId);
    if (!d || d.connId !== connId) return false;
    d.connected = false;
    d.disconnectedAt = at;
    return true;
  }

  async listDisplays() {
    return [...this.displays.values()].map((d) => structuredClone(d));
  }

  async removeDisplay(clientId: string) {
    this.displays.delete(clientId);
  }

  async publish(event: BusEvent) {
    // Async like a real broker, so code paths behave the same in both modes.
    const copy = structuredClone(event);
    queueMicrotask(() => this.bus.emit('event', copy));
  }

  subscribe(handler: (event: BusEvent) => void) {
    this.bus.on('event', handler);
    return () => this.bus.off('event', handler);
  }

  async close() {
    this.bus.removeAllListeners();
  }
}

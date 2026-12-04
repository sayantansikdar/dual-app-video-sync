import type { DisplayStatus } from '../../shared/protocol.js';

/**
 * Merges a status update for one Display. Updates can arrive from different
 * server instances, so they are ordered explicitly instead of last-write-wins:
 * a newer connection beats an older one, and within a connection a disconnect
 * is final and otherwise the most recent report wins.
 */
export function mergeDisplay(current: DisplayStatus | undefined, incoming: DisplayStatus): DisplayStatus | undefined {
  if (!current) return incoming;
  if (incoming.connId !== current.connId) {
    return incoming.connectedAt >= current.connectedAt ? incoming : undefined;
  }
  if (!current.connected) return undefined;
  if (!incoming.connected) return incoming;
  return incoming.lastSeen >= current.lastSeen ? incoming : undefined;
}

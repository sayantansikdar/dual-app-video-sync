import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isNewerState, type Command, type PlaybackState } from '../../shared/playback.js';
import type { ClientMessage, DisplayStatus, Role, ServerMessage, StoreMode } from '../../shared/protocol.js';
import { BUILTIN_VIDEOS, type VideoInfo } from '../../shared/videos.js';
import { mergeDisplay } from './mergeDisplay.js';
import { RealtimeClient, type ConnectionState } from './realtime.js';

export interface CommandResult {
  ok: boolean;
  error?: string;
  version?: number;
}

interface Options {
  role: Role;
  clientId: string;
  onState?: (state: PlaybackState) => void;
  onDisplay?: (status: DisplayStatus) => void;
  onServerSignal?: (signal: 'resync' | 'identify') => void;
}

const COMMAND_TIMEOUT_MS = 5_000;

export function useSession({ role, clientId, onState, onDisplay, onServerSignal }: Options) {
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [state, setState] = useState<PlaybackState | null>(null);
  const [displays, setDisplays] = useState<ReadonlyMap<string, DisplayStatus>>(new Map());
  const [storeMode, setStoreMode] = useState<StoreMode | null>(null);
  const [videos, setVideos] = useState<readonly VideoInfo[]>(BUILTIN_VIDEOS);
  const [clock, setClock] = useState({ offsetMs: 0, rttMs: null as number | null, synced: false });

  const stateRef = useRef<PlaybackState | null>(null);
  const pending = useRef(new Map<string, { resolve: (r: CommandResult) => void; timer: number }>());
  const callbacks = useRef({ onState, onDisplay, onServerSignal });
  callbacks.current = { onState, onDisplay, onServerSignal };

  const client = useMemo(
    () =>
      new RealtimeClient({
        role,
        clientId,
        onConnectionChange: setConnection,
        onClockSample: () => {
          setClock({ offsetMs: client.clock.offsetMs, rttMs: client.clock.latestRttMs, synced: true });
        },
        onMessage: (msg: ServerMessage) => {
          switch (msg.type) {
            case 'welcome':
              setStoreMode(msg.storeMode);
              applyState(msg.state);
              if (role === 'controller') {
                setDisplays(new Map(msg.displays.map((d) => [d.clientId, d])));
                // Older servers did not send a catalog; keep the built-ins then.
                if (Array.isArray(msg.videos) && msg.videos.length) setVideos(msg.videos);
              }
              return;
            case 'catalog':
              return setVideos(msg.videos);
            case 'state':
              return applyState(msg.state);
            case 'display':
              callbacks.current.onDisplay?.(msg.status);
              return setDisplays((prev) => {
                const merged = mergeDisplay(prev.get(msg.status.clientId), msg.status);
                if (!merged) return prev;
                const next = new Map(prev);
                next.set(msg.status.clientId, merged);
                return next;
              });
            case 'display-removed':
              return setDisplays((prev) => {
                if (!prev.has(msg.clientId)) return prev;
                const next = new Map(prev);
                next.delete(msg.clientId);
                return next;
              });
            case 'ack': {
              const p = pending.current.get(msg.commandId);
              if (!p) return;
              clearTimeout(p.timer);
              pending.current.delete(msg.commandId);
              p.resolve(msg.ok ? { ok: true, version: msg.version } : { ok: false, error: msg.error });
              return;
            }
            case 'resync':
            case 'identify':
              return callbacks.current.onServerSignal?.(msg.type);
            case 'error':
              console.warn('[server]', msg.error);
              return;
          }
        },
      }),
    // A session is bound to one role + id for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [role, clientId],
  );

  function applyState(next: PlaybackState) {
    if (!isNewerState(next, stateRef.current)) return;
    stateRef.current = next;
    setState(next);
    callbacks.current.onState?.(next);
  }

  useEffect(() => {
    client.start();
    const inflight = pending.current;
    return () => {
      client.stop();
      for (const p of inflight.values()) {
        clearTimeout(p.timer);
        p.resolve({ ok: false, error: 'session closed' });
      }
      inflight.clear();
    };
  }, [client]);

  const sendCommand = useCallback(
    (command: Command): Promise<CommandResult> => {
      const commandId = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
      if (!client.send({ type: 'command', commandId, command })) {
        return Promise.resolve({ ok: false, error: 'not connected' });
      }
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pending.current.delete(commandId);
          resolve({ ok: false, error: 'no acknowledgement from server' });
        }, COMMAND_TIMEOUT_MS);
        pending.current.set(commandId, { resolve, timer });
      });
    },
    [client],
  );

  const send = useCallback((msg: ClientMessage) => client.send(msg), [client]);
  const serverNow = useCallback(() => client.serverNow(), [client]);

  return { client, connection, state, stateRef, displays, videos, storeMode, clock, sendCommand, send, serverNow };
}

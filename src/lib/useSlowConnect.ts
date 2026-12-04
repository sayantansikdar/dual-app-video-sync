import { useEffect, useState } from 'react';
import type { ConnectionState } from './realtime.js';

/**
 * True once the socket has been trying to connect for a while. The hosted
 * server runs on a free tier that sleeps when idle, and the first connection
 * after that can take up to a minute while it boots.
 */
export function useSlowConnect(connection: ConnectionState, afterMs = 4000): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (connection !== 'connecting' && connection !== 'reconnecting') {
      setSlow(false);
      return;
    }
    const t = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(t);
  }, [connection, afterMs]);
  return slow;
}

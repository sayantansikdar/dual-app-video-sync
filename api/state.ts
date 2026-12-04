// GET /api/state: the authoritative state and every known Display, as JSON.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { respondSnapshot } from '../server/realtime.js';

export default async function handler(_req: IncomingMessage, res: ServerResponse) {
  await respondSnapshot(res, 'state');
}

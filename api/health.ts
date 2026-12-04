// GET /api/health: liveness plus which store backs this deployment.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { respondSnapshot } from '../server/realtime.js';

export default async function handler(_req: IncomingMessage, res: ServerResponse) {
  await respondSnapshot(res, 'health');
}

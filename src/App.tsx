import { useMemo } from 'react';
import { isValidClientId } from '../shared/protocol.js';
import { sessionId } from './lib/ids.js';
import { Controller } from './pages/Controller.js';
import { Display } from './pages/Display.js';
import { Home } from './pages/Home.js';
import { appPath, routePath } from './lib/paths.js';

/** Three routes, so a router library would be more code than it saves. */
export function App() {
  const route = useMemo(resolveRoute, []);
  switch (route.page) {
    case 'controller':
      document.title = 'SyncDeck · Controller';
      return <Controller />;
    case 'display':
      document.title = `SyncDeck · ${route.clientId}`;
      return <Display clientId={route.clientId} />;
    default:
      document.title = 'SyncDeck';
      return <Home />;
  }
}

type Route = { page: 'home' } | { page: 'controller' } | { page: 'display'; clientId: string };

function resolveRoute(): Route {
  const path = routePath();
  if (path === '/controller') return { page: 'controller' };
  const m = path.match(/^\/display(?:\/([^/]+))?$/);
  if (m) {
    const requested = m[1] ? decodeURIComponent(m[1]) : null;
    if (requested && isValidClientId(requested)) return { page: 'display', clientId: requested };
    // /display (or an invalid ID): give this tab a stable ID and put it in the
    // URL, so a reload keeps the same identity.
    const id = sessionId('display', 'd');
    history.replaceState(null, '', appPath(`/display/${id}`));
    return { page: 'display', clientId: id };
  }
  return { page: 'home' };
}

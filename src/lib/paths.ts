// The app can be served from a sub-path (GitHub Pages project sites live at
// /<repo>/), so every in-app URL goes through these helpers instead of being
// written as an absolute path. BASE_URL comes from Vite's `base` option.
const BASE = import.meta.env.BASE_URL.replace(/\/+$/, '');

/** "/display" -> "/dual-app-video-sync/display" (or unchanged at the root). */
export function appPath(path: string): string {
  return BASE + (path.startsWith('/') ? path : `/${path}`);
}

/** Absolute URL for sharing, e.g. the display link. */
export function appUrl(path: string): string {
  return location.origin + appPath(path);
}

/** Current route with the base stripped: "/dual-app-video-sync/controller" -> "/controller". */
export function routePath(): string {
  let path = location.pathname;
  if (BASE && (path === BASE || path.startsWith(`${BASE}/`))) path = path.slice(BASE.length);
  return path.replace(/\/+$/, '') || '/';
}

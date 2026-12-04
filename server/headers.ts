/**
 * Headers on every API and media response. Nothing the API returns is meant
 * to be rendered as a page, hence the locked-down, sandboxing CSP: even a
 * crafted upload opened directly in a tab cannot run script.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
  // The frontend lives on another origin (GitHub Pages) and must be able to
  // embed media and read JSON from here.
  'cross-origin-resource-policy': 'cross-origin',
};

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function randomId(prefix: string, length = 4): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return `${prefix}-${Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('')}`;
}

/**
 * An ID that is stable for this tab (survives reloads) but differs between
 * tabs. Note: "Duplicate tab" copies sessionStorage, so a duplicated Display
 * starts with the same ID; the server resolves that (newest connection wins).
 */
export function sessionId(key: string, prefix: string): string {
  try {
    const existing = sessionStorage.getItem(`syncdeck:${key}`);
    if (existing) return existing;
    const id = randomId(prefix);
    sessionStorage.setItem(`syncdeck:${key}`, id);
    return id;
  } catch {
    return randomId(prefix);
  }
}

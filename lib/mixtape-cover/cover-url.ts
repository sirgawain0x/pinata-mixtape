const DEFAULT_GROVE_ORIGIN = "https://api.grove.storage";
const SAFE_LENS_KEY_RE = /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/;

function tryHttpsOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getAllowedGroveOrigins(): Set<string> {
  const origins = new Set<string>([DEFAULT_GROVE_ORIGIN]);
  const candidates = [
    process.env.NEXT_PUBLIC_GROVE_ORIGIN,
    process.env.MIXTAPE_COVER_SEPOLIA_GROVE_API_URL,
    process.env.MIXTAPE_COVER_MAINNET_GROVE_API_URL
  ];
  for (const candidate of candidates) {
    const origin = tryHttpsOrigin(candidate);
    if (origin) origins.add(origin);
  }
  return origins;
}

export function isValidLensCoverUri(value: string): boolean {
  if (!value.startsWith("lens://")) return false;
  const key = value.slice("lens://".length);
  if (!key || key.length > 512) return false;
  if (key.includes("..") || /\s/.test(key)) return false;
  return SAFE_LENS_KEY_RE.test(key);
}

/**
 * Validates and normalizes mix cover URLs so only Lens Grove (`lens://` or an
 * approved HTTPS Grove storage origin) may be persisted.
 */
export function normalizeMixCoverUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";

  if (isValidLensCoverUri(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      getAllowedGroveOrigins().has(parsed.origin)
    ) {
      return parsed.toString();
    }
  } catch {
    // fall through to throw
  }

  throw Object.assign(
    new Error("Cover URL must use lens:// or an approved Lens Grove storage origin."),
    { status: 400 }
  );
}

/**
 * Resolves a stored mix cover URL for display, rejecting unapproved origins or schemes.
 */
export function resolveMixCoverDisplayUrl(coverUrl?: string | null): string | null {
  const trimmed = coverUrl?.trim();
  if (!trimmed) return null;

  if (isValidLensCoverUri(trimmed)) {
    const key = trimmed.slice("lens://".length);
    return `${DEFAULT_GROVE_ORIGIN}/${encodeURIComponent(key)}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      getAllowedGroveOrigins().has(parsed.origin)
    ) {
      return parsed.toString();
    }
  } catch {
    return null;
  }

  return null;
}

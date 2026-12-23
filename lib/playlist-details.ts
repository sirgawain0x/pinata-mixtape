export const DJ_PERSONAS = [
  "Velvet Static",
  "Chrome Cassette",
  "Soft Signal",
  "Night Bus",
  "Daydream FM",
] as const;

export const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

const SLUG_FILLER_WORDS = new Set([
  "for", "the", "and", "with", "of", "in", "on", "at", "to", "a", "an",
  "by", "from", "into", "your", "my", "our", "mix", "mixtape", "playlist",
  "songs", "tracks", "music", "vibes", "grooves", "beats", "session",
  "sessions", "radio",
]);

export function slugifyMixTitle(title: string): string {
  const normalized = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  let base = normalized;
  if (normalized.length > 48) {
    const words = normalized.split("-").filter(Boolean);
    if (words.length <= 1) {
      base = normalized.slice(0, 48);
    } else {
      const filtered = words.filter((word) => !SLUG_FILLER_WORDS.has(word));
      const keywords = filtered.length > 0 ? filtered : words;
      const joinedKeywords = keywords.join("-");
      if (joinedKeywords.length <= 48) {
        base = joinedKeywords;
      } else if (keywords.length === 1) {
        base = keywords[0].slice(0, 48);
      } else {
        const first = keywords[0];
        const last = keywords[keywords.length - 1];
        if (first.length + 1 + last.length > 48) {
          base = last.length <= 48 ? last : normalized.slice(0, 48);
        } else {
          const middle: string[] = [];
          for (let i = 1; i < keywords.length - 1; i += 1) {
            const candidate = [first, ...middle, keywords[i], last].join("-");
            if (candidate.length <= 48) {
              middle.push(keywords[i]);
            } else {
              break;
            }
          }
          base = [first, ...middle, last].join("-");
        }
      }
    }
    base = base.replace(/-+$/g, "");
  }
  if (base.length >= 3 && SLUG_REGEX.test(base)) return base;
  const padded = (base || "tape").padEnd(3, "0").slice(0, 48);
  return padded.replace(/-+$/g, "") || "tape";
}

export function sanitizeAgentSourceUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return "";
  try {
    const url = new URL(trimmed);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    return trimmed;
  } catch {
    return "";
  }
}

export type PlaylistDetails = {
  creators: string[];
  genre: string;
  sourceUrl: string;
};

function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400 });
}

/** Validate API inputs before storing metadata or rendering an outbound link. */
export function parsePlaylistDetails(input: Partial<PlaylistDetails>): Partial<PlaylistDetails> {
  const details: Partial<PlaylistDetails> = {};
  if (input.creators !== undefined) {
    if (!Array.isArray(input.creators) || input.creators.length > 20 ||
      input.creators.some((name) => typeof name !== "string" || name.length > 120)) {
      invalid("Provide up to 20 creator names, each at most 120 characters.");
    }
    details.creators = [...new Set(input.creators.map((name) => name.trim()).filter(Boolean))];
  }
  if (input.genre !== undefined) {
    if (typeof input.genre !== "string" || input.genre.length > 80) invalid("Genre must be at most 80 characters.");
    details.genre = input.genre.trim();
  }
  if (input.sourceUrl !== undefined) {
    if (typeof input.sourceUrl !== "string" || input.sourceUrl.length > 2048) invalid("Provide a valid playlist URL.");
    const value = input.sourceUrl.trim();
    if (value) {
      try {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) invalid("Use an http or https playlist URL without credentials.");
      } catch {
        invalid("Use an http or https playlist URL without credentials.");
      }
    }
    details.sourceUrl = value;
  }
  return details;
}

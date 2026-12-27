export type MediaSessionTrackInfo = {
  title: string;
  artist?: string;
  album?: string;
  artworkUrl?: string;
  origin?: string;
};

export type MediaSessionArtworkEntry = {
  src: string;
  sizes?: string;
  type?: string;
};

export type MediaSessionMetadataPayload = {
  title: string;
  artist: string;
  album: string;
  artwork: MediaSessionArtworkEntry[];
};

export type MediaSessionPositionInput = {
  duration: number;
  position: number;
  playbackRate?: number;
};

export type MediaSessionPositionState = {
  duration: number;
  position: number;
  playbackRate: number;
};

function resolveArtworkSrc(artworkUrl: string | undefined, origin: string): string | null {
  const trimmed = artworkUrl?.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/")) {
    return origin ? `${origin}${trimmed}` : trimmed;
  }
  return null;
}

export function buildMediaSessionMetadata(info: MediaSessionTrackInfo): MediaSessionMetadataPayload {
  const origin = info.origin?.trim().replace(/\/+$/, "") ?? "";
  const artwork: MediaSessionArtworkEntry[] = [];

  const customSrc = resolveArtworkSrc(info.artworkUrl, origin);
  if (customSrc) {
    artwork.push({ src: customSrc });
  }

  artwork.push(
    {
      src: origin ? `${origin}/app/icons/icon-192.png` : "/app/icons/icon-192.png",
      sizes: "192x192",
      type: "image/png"
    },
    {
      src: origin ? `${origin}/app/icons/icon-512.png` : "/app/icons/icon-512.png",
      sizes: "512x512",
      type: "image/png"
    }
  );

  return {
    title: info.title?.trim() || "Creative Mixtape",
    artist: info.artist?.trim() || "Creative Mixtape",
    album: info.album?.trim() || "Creative Mixtape",
    artwork
  };
}

export function clampPositionState(input: MediaSessionPositionInput): MediaSessionPositionState | null {
  const { duration, position, playbackRate = 1 } = input;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  if (!Number.isFinite(position)) return null;
  const safeRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  const clampedPosition = Math.min(Math.max(0, position), duration);
  return {
    duration,
    position: clampedPosition,
    playbackRate: safeRate
  };
}

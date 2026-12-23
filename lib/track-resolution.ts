import type { MusicBrainzRecording } from "./musicbrainz";
import type { TrackInput } from "./mixtapes";
import { buildYoutubeSearchUrl } from "./recording-links";
import { inferAssistantTrackEmbed } from "./song-playback";

export const YOUTUBE_RESOLVE_TIMEOUT_MS = 7_000;
export const MUSICBRAINZ_ENRICH_TIMEOUT_MS = 3_000;

export type SongQueryInput = {
  title: string;
  artist: string;
};

type ResolveDeps = {
  findYoutubeVideo?: (
    recording: { title: string; artist: string },
    signal?: AbortSignal,
  ) => Promise<
    | { kind: "video"; videoId: string; watchUrl: string }
    | { kind: "search_fallback"; searchUrl: string }
  >;
  searchMusicBrainz?: (options: {
    title?: string;
    artist?: string;
    limit?: number;
    signal?: AbortSignal;
  }) => Promise<{ query: string; recordings: MusicBrainzRecording[] }>;
};

function formatDurationMs(durationMs?: number | null): string {
  if (!durationMs || durationMs <= 0) return "";
  return `${Math.floor(durationMs / 60000)}:${String(Math.floor(durationMs / 1000) % 60).padStart(2, "0")}`;
}

function slugId(title: string, artist: string): string {
  const clean = `${artist}-${title}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `q:${clean || "track"}`;
}

function withOptionalTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    promise
      .then((value) => resolve(value))
      .catch(() => resolve(undefined))
      .finally(() => clearTimeout(timer));
  });
}

export function normalizeSongQueries(rawQueries: unknown[], maxCount = 6): SongQueryInput[] {
  return rawQueries.slice(0, maxCount).flatMap((q) => {
    if (!q || typeof q !== "object") return [];
    const rec = q as { title?: unknown; artist?: unknown };
    const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 160) : "";
    const artist = typeof rec.artist === "string" ? rec.artist.trim().slice(0, 120) : "";
    return title ? [{ title, artist }] : [];
  });
}

/**
 * Shared YouTube-first parallel track resolver for both Hermes and AI Gateway.
 * MusicBrainz enrichment runs in parallel as optional metadata and never drops tracks.
 */
export async function resolveSongQueriesYouTubeFirst(
  rawQueries: unknown[],
  signal?: AbortSignal,
  deps?: ResolveDeps,
): Promise<{ tracks: TrackInput[]; resolvedIds: string[] }> {
  const normalizedQueries = normalizeSongQueries(rawQueries, 6);
  if (!normalizedQueries.length) {
    return { tracks: [], resolvedIds: [] };
  }

  let findYoutubeVideo = deps?.findYoutubeVideo;
  let searchMusicBrainz = deps?.searchMusicBrainz;
  if (!findYoutubeVideo || !searchMusicBrainz) {
    const [mbMod, ytMod] = await Promise.all([
      searchMusicBrainz ? Promise.resolve(null) : import("./musicbrainz"),
      findYoutubeVideo ? Promise.resolve(null) : import("./youtube-data-lookup-core"),
    ]);
    if (!searchMusicBrainz && mbMod) searchMusicBrainz = mbMod.searchMusicBrainzRecordings;
    if (!findYoutubeVideo && ytMod) findYoutubeVideo = ytMod.findYoutubeVideoForRecording;
  }

  const ytDeadline = AbortSignal.timeout(YOUTUBE_RESOLVE_TIMEOUT_MS);
  const ytSignal = signal ? AbortSignal.any([signal, ytDeadline]) : ytDeadline;
  const mbDeadline = AbortSignal.timeout(MUSICBRAINZ_ENRICH_TIMEOUT_MS);
  const mbSignal = signal ? AbortSignal.any([signal, mbDeadline]) : mbDeadline;

  const resolved = await Promise.all(
    normalizedQueries.map(async ({ title, artist }): Promise<TrackInput | null> => {
      if (ytSignal.aborted) {
        const searchUrl = buildYoutubeSearchUrl(title, artist);
        const embed = inferAssistantTrackEmbed(searchUrl, "");
        return {
          title,
          artist: artist || "Unknown Artist",
          musicbrainzId: slugId(title, artist),
          listenUrl: searchUrl,
          youtubeUrl: embed.youtubeUrl || "",
          embedSourceKind: embed.embedSourceKind,
          embedIframeUrl: embed.embedIframeUrl,
        };
      }

      const [ytResult, mbResult] = await Promise.all([
        findYoutubeVideo!({ title, artist }, ytSignal).catch(() => ({
          kind: "search_fallback" as const,
          searchUrl: buildYoutubeSearchUrl(title, artist),
        })),
        withOptionalTimeout(
          searchMusicBrainz!({ title, artist, limit: 1, signal: mbSignal }).then(
            (res) => res.recordings[0] as MusicBrainzRecording | undefined,
          ),
          MUSICBRAINZ_ENRICH_TIMEOUT_MS,
        ),
      ]);

      const youtubeWatchUrl = ytResult.kind === "video" ? ytResult.watchUrl : "";
      const listenUrl = ytResult.kind === "video" ? ytResult.watchUrl : ytResult.searchUrl;
      const embed = inferAssistantTrackEmbed(listenUrl, youtubeWatchUrl);
      const stableId =
        mbResult?.id ||
        (ytResult.kind === "video" ? `yt:${ytResult.videoId}` : slugId(title, artist));

      return {
        title: mbResult?.title || title,
        artist: mbResult?.artistCredit || artist || "YouTube",
        releaseYear: mbResult?.firstReleaseDate ? mbResult.firstReleaseDate.slice(0, 4) : "",
        releaseDate: mbResult?.firstReleaseDate || "",
        albumTitle: mbResult?.releaseTitles?.[0] ?? "",
        duration: formatDurationMs(mbResult?.length),
        musicbrainzId: stableId,
        musicbrainzUrl: mbResult?.url || "",
        listenUrl,
        youtubeUrl: embed.youtubeUrl || youtubeWatchUrl,
        embedSourceKind: embed.embedSourceKind,
        embedIframeUrl: embed.embedIframeUrl,
      };
    }),
  );

  const seen = new Set<string>();
  const tracks: TrackInput[] = [];
  const resolvedIds: string[] = [];
  for (const track of resolved) {
    if (!track) continue;
    const id = track.musicbrainzId || slugId(track.title, track.artist);
    if (seen.has(id)) continue;
    seen.add(id);
    tracks.push(track);
    resolvedIds.push(id);
  }
  return { tracks, resolvedIds };
}

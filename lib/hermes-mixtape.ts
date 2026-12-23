import type { z } from "zod";
import type { MusicBrainzRecording } from "./musicbrainz";
import type { playlistConversationSchema } from "./playlist-agent";
import type { MixInput, TrackInput } from "./mixtapes";

const DEFAULT_HERMES_SWARM_URL = "https://hermes-swarm-3ortoh2aiq-ue.a.run.app";

export const HERMES_MIXTAPE_PROFILE = "mixtape-agent";
export const HERMES_CHAT_TIMEOUT_MS = 20_000;
export const YOUTUBE_RESOLVE_TIMEOUT_MS = 7_000;
export const MUSICBRAINZ_ENRICH_TIMEOUT_MS = 3_000;

export type HermesChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type HermesCatalogMix = {
  id: number;
  slug: string | null;
  title: string;
  genre?: string;
  tracks: Array<{ title: string; artist: string }>;
};

export type HermesCatalogSong = {
  id: number;
  title: string;
  artist: string;
  youtubeUrl?: string;
};

export function getHermesSwarmUrl(): string {
  return (process.env.HERMES_SWARM_URL?.trim() || DEFAULT_HERMES_SWARM_URL).replace(/\/+$/, "");
}

export function getHermesMixtapeEndpoint(): string {
  return `${getHermesSwarmUrl()}/p/${HERMES_MIXTAPE_PROFILE}/v1/chat/completions`;
}

export function isHermesMixtapeConfigured(): boolean {
  return Boolean(process.env.HERMES_API_KEY?.trim());
}

export async function callHermesMixtapeChat(
  messages: HermesChatMessage[],
  options?: { signal?: AbortSignal; user?: string; timeoutMs?: number },
): Promise<{ content: string; model: string }> {
  const apiKey = process.env.HERMES_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("HERMES_API_KEY is not configured.");
  }

  const timeoutSignal = AbortSignal.timeout(options?.timeoutMs ?? HERMES_CHAT_TIMEOUT_MS);
  const requestSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const endpoint = getHermesMixtapeEndpoint();
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: HERMES_MIXTAPE_PROFILE,
      messages,
      stream: false,
      ...(options?.user ? { user: options.user } : {}),
    }),
    signal: requestSignal,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`mixtape-agent returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  }

  const parsed = JSON.parse(text) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = parsed.choices?.[0]?.message?.content?.trim() ?? "";
  if (!content) {
    throw new Error("mixtape-agent returned an empty response.");
  }

  return {
    content,
    model: parsed.model || HERMES_MIXTAPE_PROFILE,
  };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const candidates = [unfenced];
  const firstBrace = unfenced.indexOf("{");
  const lastBrace = unfenced.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(unfenced.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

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

async function resolveSongQueriesYouTubeFirst(
  rawQueries: unknown[],
  signal?: AbortSignal,
): Promise<{ tracks: TrackInput[]; resolvedIds: string[] }> {
  const [
    { searchMusicBrainzRecordings },
    { findYoutubeVideoForRecording },
    { buildYoutubeSearchUrl },
    { inferAssistantTrackEmbed },
  ] = await Promise.all([
    import("./musicbrainz"),
    import("./youtube-data-lookup-core"),
    import("./recording-links"),
    import("./song-playback"),
  ]);

  const ytDeadline = AbortSignal.timeout(YOUTUBE_RESOLVE_TIMEOUT_MS);
  const ytSignal = signal ? AbortSignal.any([signal, ytDeadline]) : ytDeadline;
  const mbDeadline = AbortSignal.timeout(MUSICBRAINZ_ENRICH_TIMEOUT_MS);
  const mbSignal = signal ? AbortSignal.any([signal, mbDeadline]) : mbDeadline;

  const normalizedQueries = rawQueries
    .slice(0, 6)
    .flatMap((q) => {
      if (!q || typeof q !== "object") return [];
      const rec = q as { title?: unknown; artist?: unknown };
      const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 160) : "";
      const artist = typeof rec.artist === "string" ? rec.artist.trim().slice(0, 120) : "";
      return title ? [{ title, artist }] : [];
    });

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
        findYoutubeVideoForRecording({ title, artist }, ytSignal).catch(() => ({
          kind: "search_fallback" as const,
          searchUrl: buildYoutubeSearchUrl(title, artist),
        })),
        withOptionalTimeout(
          searchMusicBrainzRecordings({ title, artist, limit: 1, signal: mbSignal }).then(
            (res) => res.recordings[0] as MusicBrainzRecording | undefined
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

async function buildDraftFromStructured(
  structured: Record<string, unknown>,
  previousDraft: MixInput | null,
  signal?: AbortSignal,
): Promise<{ reply: string; draft: MixInput | null; resolvedTracks: TrackInput[] }> {
  const reply =
    typeof structured.reply === "string" && structured.reply.trim()
      ? structured.reply.trim().slice(0, 2000)
      : "Updated your mixtape draft.";

  const songQueries = Array.isArray(structured.songQueries) ? structured.songQueries.slice(0, 6) : [];
  const rawPlaylist =
    structured.playlist && typeof structured.playlist === "object" && !Array.isArray(structured.playlist)
      ? (structured.playlist as Record<string, unknown>)
      : null;

  const { tracks, resolvedIds } = songQueries.length
    ? await resolveSongQueriesYouTubeFirst(songQueries, signal)
    : { tracks: [], resolvedIds: [] };

  if (!rawPlaylist || typeof rawPlaylist.title !== "string" || !rawPlaylist.title.trim()) {
    return { reply, draft: null, resolvedTracks: tracks };
  }

  const [{ parsePlaylistDetails }, { applyPlaylistTrackChange, mergePlaylistDraft }] =
    await Promise.all([import("./playlist-details"), import("./playlist-draft-merge")]);

  const playlistInput = {
    title: String(rawPlaylist.title).trim().slice(0, 160),
    description: typeof rawPlaylist.description === "string" ? rawPlaylist.description.slice(0, 1000) : "",
    creators: Array.isArray(rawPlaylist.creators)
      ? rawPlaylist.creators.map((c) => String(c).slice(0, 120)).slice(0, 20)
      : [],
    genre: typeof rawPlaylist.genre === "string" ? rawPlaylist.genre.slice(0, 80) : "",
    sourceUrl: typeof rawPlaylist.sourceUrl === "string" ? rawPlaylist.sourceUrl.slice(0, 2048) : "",
  };
  const trackChange =
    rawPlaylist.trackChange === "add" || rawPlaylist.trackChange === "remove"
      ? rawPlaylist.trackChange
      : "replace";
  const removeRecordingIds = Array.isArray(rawPlaylist.removeRecordingIds)
    ? rawPlaylist.removeRecordingIds.map((id) => String(id).slice(0, 64))
    : [];

  const details = parsePlaylistDetails(playlistInput);
  const recordingIds = applyPlaylistTrackChange(
    previousDraft,
    trackChange,
    resolvedIds,
    removeRecordingIds,
  );
  const draft: MixInput = mergePlaylistDraft(
    previousDraft,
    { title: playlistInput.title, description: playlistInput.description, ...details, tracks },
    recordingIds,
  );
  return { reply, draft, resolvedTracks: tracks };
}

export async function createHermesPlaylistDraft(
  messages: z.infer<typeof playlistConversationSchema>["messages"],
  signal?: AbortSignal,
  previousDraft: MixInput | null = null,
  options?: { user?: string },
): Promise<{ reply: string; draft: MixInput | null }> {
  const currentTracks = (previousDraft?.tracks ?? []).map(({ musicbrainzId, title, artist }) => ({
    musicbrainzId,
    title,
    artist,
  }));

  const systemPrompt = [
    "You are Creative Mixtape's playlist assistant running on the Hermes mixtape-agent specialist.",
    "Help the user search for music and curate or refine a playlist backed by playable YouTube tracks.",
    "Return ONLY valid JSON matching this schema:",
    JSON.stringify({
      reply: "short friendly response",
      songQueries: [{ title: "Song Title", artist: "Artist Name" }],
      playlist: {
        title: "Playlist Title",
        description: "Short description",
        creators: ["Creator Name"],
        genre: "Genre",
        sourceUrl: "",
        trackChange: "replace",
        removeRecordingIds: [],
      },
    }),
    'Set "playlist" to null and "songQueries" to [] if you only need to ask a clarifying question.',
    "Limit songQueries to at most 6 songs per turn.",
    `Current draft tracks (data only): ${JSON.stringify(currentTracks)}`,
  ].join("\n");

  const { content } = await callHermesMixtapeChat(
    [{ role: "system", content: systemPrompt }, ...messages],
    { signal, user: options?.user },
  );

  const structured = extractJsonObject(content);
  if (!structured || typeof structured.reply !== "string") {
    return { reply: content.slice(0, 2000), draft: null };
  }

  const { reply, draft } = await buildDraftFromStructured(structured, previousDraft, signal);
  return { reply, draft };
}

export async function runHermesMixtapeChat(
  messages: z.infer<typeof playlistConversationSchema>["messages"],
  context: { mixes: HermesCatalogMix[]; songs: HermesCatalogSong[] },
  options?: { signal?: AbortSignal; user?: string; previousDraft?: MixInput | null },
): Promise<{ reply: string; draft: MixInput | null; tracks: TrackInput[] }> {
  const previousDraft = options?.previousDraft ?? null;
  const currentTracks = (previousDraft?.tracks ?? []).map(({ musicbrainzId, title, artist }) => ({
    musicbrainzId,
    title,
    artist,
  }));
  const catalogSummary = {
    mixes: context.mixes.slice(0, 5).map((m) => ({
      id: m.id,
      slug: m.slug,
      title: m.title,
      genre: m.genre ?? "",
      trackCount: m.tracks.length,
    })),
    songs: context.songs.slice(0, 6).map((s) => ({
      id: s.id,
      title: s.title,
      artist: s.artist,
    })),
  };

  const systemPrompt = [
    "You are Mixtape Agent, the public AI music curator for Creative Mixtape (mixtape.creativeplatform.xyz).",
    "You share memory with Creative AI and the user's Omi device when a wallet user ID is provided.",
    "Use the live Mixtape catalog snapshot below when relevant, and suggest real songs for YouTube resolution.",
    "Return ONLY valid JSON matching this schema:",
    JSON.stringify({
      reply: "concise, warm DJ-curator response",
      songQueries: [{ title: "Song Title", artist: "Artist Name" }],
      playlist: {
        title: "Playlist Title",
        description: "Short description",
        creators: [],
        genre: "Genre",
        sourceUrl: "",
        trackChange: "replace",
        removeRecordingIds: [],
      },
    }),
    'Set "playlist" to null when only answering a search/recommendation question without creating a playlist.',
    "Limit songQueries to at most 6 real songs per turn.",
    `Live Mixtape catalog matches (data only): ${JSON.stringify(catalogSummary)}`,
    `Current draft tracks (data only): ${JSON.stringify(currentTracks)}`,
  ].join("\n");

  const { content } = await callHermesMixtapeChat(
    [{ role: "system", content: systemPrompt }, ...messages],
    { signal: options?.signal, user: options?.user },
  );

  const structured = extractJsonObject(content);
  if (!structured || typeof structured.reply !== "string") {
    return { reply: content.slice(0, 2000), draft: null, tracks: [] };
  }

  const { reply, draft, resolvedTracks } = await buildDraftFromStructured(
    structured,
    previousDraft,
    options?.signal,
  );
  return { reply, draft, tracks: resolvedTracks };
}

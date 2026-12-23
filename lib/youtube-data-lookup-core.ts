import { fetchWithTimeout } from "./outbound";
import { buildYoutubeSearchUrl } from "./recording-links";
import { youtubeVideoId } from "./youtube";

const YOUTUBE_SEARCH_URL = "https://www.googleapis.com/youtube/v3/search";
const YOUTUBE_VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
const LOOKUP_TIMEOUT_MS = 4_000;
const MAX_CACHE_ENTRIES = 500;
const MAX_RESULTS = 3;

export type YoutubeLookupInput = {
  musicbrainzId?: string;
  title: string;
  artist: string;
  durationMs?: number | null;
};

export type YoutubeLookupResult =
  | { kind: "video"; watchUrl: string; videoId: string }
  | { kind: "search_fallback"; searchUrl: string };

type YoutubeApiItem = {
  id?: { videoId?: string };
  snippet?: {
    title?: string;
    channelTitle?: string;
    thumbnails?: {
      high?: { url?: string };
      medium?: { url?: string };
      default?: { url?: string };
    };
  };
  contentDetails?: { duration?: string };
};

export type YoutubeSongSearchResult = {
  videoId: string;
  watchUrl: string;
  embedUrl: string;
  title: string;
  rawTitle: string;
  artist: string;
  channelTitle: string;
  thumbnailUrl: string;
  duration: string;
  durationSeconds: number | null;
};

type SearchCacheEntry = {
  expiresAt: number;
  results: YoutubeSongSearchResult[];
};

const SEARCH_CACHE_TTL_MS = 15 * 60_000;
const searchCache = new Map<string, SearchCacheEntry>();
const searchCacheOrder: string[] = [];

function rememberSearchCache(cacheKey: string, results: YoutubeSongSearchResult[]) {
  if (searchCache.has(cacheKey)) {
    searchCache.set(cacheKey, { expiresAt: Date.now() + SEARCH_CACHE_TTL_MS, results });
    return;
  }
  searchCache.set(cacheKey, { expiresAt: Date.now() + SEARCH_CACHE_TTL_MS, results });
  searchCacheOrder.push(cacheKey);
  while (searchCacheOrder.length > MAX_CACHE_ENTRIES) {
    const oldest = searchCacheOrder.shift();
    if (oldest) searchCache.delete(oldest);
  }
}

function formatDurationSeconds(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "";
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

const NOISE_SUFFIX_RE =
  /\s*[\(\[]\s*(official\s+(music\s+)?video|official\s+audio|official\s+visualizer|official\s+lyric\s+video|lyric\s+video|lyrics|audio|music\s+video|visualizer|hd|4k|hq|remastered(?:\s+\d{4})?)\s*[\)\]]\s*/gi;

export function parseYoutubeTrackTitle(
  rawTitle: string,
  channelTitle: string
): { title: string; artist: string } {
  const cleanedChannel = channelTitle.replace(/\s*-\s*Topic\s*$/i, "").replace(/VEVO$/i, "").trim();
  const decoded = rawTitle
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
  const stripped = decoded.replace(NOISE_SUFFIX_RE, " ").replace(/\s+/g, " ").trim();
  const match = /^(.{1,80}?)\s*(?:[-–—|])\s*(.{1,120})$/.exec(stripped);
  if (match) {
    const artist = match[1].trim();
    const title = match[2].trim();
    if (artist && title) return { artist, title };
  }
  return {
    title: stripped || decoded,
    artist: cleanedChannel || "YouTube",
  };
}

export type YoutubeUpstreamError = {
  status: number;
  reason: string;
};

async function readYoutubeErrorReason(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as {
    error?: {
      status?: string;
      errors?: Array<{ reason?: string }>;
    };
  } | null;
  const raw =
    body?.error?.errors?.[0]?.reason ||
    body?.error?.status ||
    `http_${response.status}`;
  return String(raw)
    .replace(/[^A-Za-z0-9_.-]/g, "")
    .slice(0, 64) || `http_${response.status}`;
}

export async function searchYoutubeSongs(
  query: string,
  options: { limit?: number; signal?: AbortSignal } = {}
): Promise<{
  results: YoutubeSongSearchResult[];
  configured: boolean;
  upstreamError?: YoutubeUpstreamError;
}> {
  const normalizedQuery = query.trim().replace(/\s+/g, " ").slice(0, 160);
  if (!normalizedQuery) return { results: [], configured: Boolean(readYoutubeApiKey()) };

  const apiKey = readYoutubeApiKey();
  if (!apiKey) return { results: [], configured: false };

  const limit = Math.min(Math.max(Math.floor(options.limit ?? 6), 1), 10);
  const cacheKey = JSON.stringify([normalizedQuery.toLowerCase(), limit]);
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { results: cached.results, configured: true };
  }

  const fetchItems = async (
    withMusicCategory: boolean
  ): Promise<{ ok: true; items: YoutubeApiItem[] } | { ok: false; status: number; reason: string }> => {
    const url = new URL(YOUTUBE_SEARCH_URL);
    const params: Record<string, string> = {
      part: "snippet",
      type: "video",
      videoEmbeddable: "true",
      maxResults: String(Math.min(limit + 2, 10)),
      q: normalizedQuery,
      key: apiKey,
    };
    if (withMusicCategory) params.videoCategoryId = "10";
    url.search = new URLSearchParams(params).toString();
    const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    const lookupSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetchWithTimeout(url, { signal: lookupSignal }, LOOKUP_TIMEOUT_MS);
    if (!response.ok) {
      const reason = await readYoutubeErrorReason(response);
      console.error("[youtube-search] upstream error", {
        status: response.status,
        reason,
        withMusicCategory,
      });
      return { ok: false, status: response.status, reason };
    }
    return { ok: true, items: parseYoutubeSearchResponse(await response.json()) };
  };

  try {
    const first = await fetchItems(true);
    if (!first.ok) {
      return {
        results: [],
        configured: true,
        upstreamError: { status: first.status, reason: first.reason },
      };
    }

    let items = first.items;
    if (items.length === 0) {
      const second = await fetchItems(false);
      if (!second.ok) {
        return {
          results: [],
          configured: true,
          upstreamError: { status: second.status, reason: second.reason },
        };
      }
      items = second.items;
    }

    const validItems = items.filter((item) => {
      const id = item.id?.videoId;
      if (!id || !youtubeVideoId(`https://youtu.be/${id}`)) return false;
      const combined = `${item.snippet?.title ?? ""} ${item.snippet?.channelTitle ?? ""}`.toLowerCase();
      return !KARAOKE_PATTERN.test(combined);
    });

    const videoIds = validItems.map((item) => item.id!.videoId!);
    if (videoIds.length > 0) {
      const detailsUrl = new URL(YOUTUBE_VIDEOS_URL);
      detailsUrl.search = new URLSearchParams({
        part: "contentDetails",
        id: videoIds.join(","),
        key: apiKey,
      }).toString();
      const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
      const lookupSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const details = await fetchWithTimeout(detailsUrl, { signal: lookupSignal }, LOOKUP_TIMEOUT_MS)
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null) as { items?: { id: string; contentDetails?: YoutubeApiItem["contentDetails"] }[] } | null;
      const byId = new Map(details?.items?.map((item) => [item.id, item.contentDetails]));
      for (const item of validItems) {
        if (item.id?.videoId) item.contentDetails = byId.get(item.id.videoId);
      }
    }

    const results: YoutubeSongSearchResult[] = validItems.slice(0, limit).map((item) => {
      const videoId = item.id!.videoId!;
      const rawTitle = item.snippet?.title ?? "";
      const channelTitle = item.snippet?.channelTitle ?? "";
      const parsed = parseYoutubeTrackTitle(rawTitle, channelTitle);
      const durationSeconds = parseYoutubeDurationSeconds(item.contentDetails?.duration);
      const thumbnailUrl =
        item.snippet?.thumbnails?.medium?.url ??
        item.snippet?.thumbnails?.high?.url ??
        item.snippet?.thumbnails?.default?.url ??
        `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
      return {
        videoId,
        watchUrl: watchUrlForVideoId(videoId),
        embedUrl: `https://www.youtube.com/embed/${videoId}`,
        title: parsed.title,
        rawTitle,
        artist: parsed.artist,
        channelTitle,
        thumbnailUrl,
        duration: formatDurationSeconds(durationSeconds),
        durationSeconds,
      };
    });

    rememberSearchCache(cacheKey, results);
    return { results, configured: true };
  } catch (err) {
    const errName = (err as Error)?.name;
    const reason =
      errName === "TimeoutError" || errName === "AbortError" ? "timeout" : "network_error";
    console.error("[youtube-search] request failed", { reason });
    return {
      results: [],
      configured: true,
      upstreamError: { status: 502, reason },
    };
  }
}

const cache = new Map<string, string>();
const cacheOrder: string[] = [];

function rememberCache(cacheKey: string, watchUrl: string) {
  if (cache.has(cacheKey)) {
    cache.set(cacheKey, watchUrl);
    return;
  }
  cache.set(cacheKey, watchUrl);
  cacheOrder.push(cacheKey);
  while (cacheOrder.length > MAX_CACHE_ENTRIES) {
    const oldest = cacheOrder.shift();
    if (oldest) cache.delete(oldest);
  }
}

export function buildYoutubeDataSearchQuery(title: string, artist: string): string {
  return [artist.trim(), title.trim()].filter(Boolean).join(" ").replace(/\s+/g, " ");
}

export function parseYoutubeDurationSeconds(iso?: string): number | null {
  if (!iso?.startsWith("PT")) return null;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(iso);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  if (![hours, minutes, seconds].every(Number.isFinite)) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

const KARAOKE_PATTERN = /\b(karaoke|cover version|cover by|tribute to|8\s*bit|8-bit)\b/i;

function normalizedTokens(value: string): string[] {
  return value
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

export function scoreYoutubeSearchCandidate(
  item: YoutubeApiItem,
  artist: string,
  title: string,
  durationMs?: number | null
): number {
  const videoTitle = item.snippet?.title ?? "";
  const channel = item.snippet?.channelTitle ?? "";
  const combined = `${videoTitle} ${channel}`.toLowerCase();
  const artistTokens = normalizedTokens(artist);
  const titleTokens = normalizedTokens(title);
  let score = 0;

  const matchedArtist = artistTokens.some((token) => token.length > 2 && combined.includes(token));
  if (matchedArtist) score += 40;
  const matchedTitle = titleTokens.some((token) => token.length > 2 && combined.includes(token));
  if (matchedTitle) score += 25;

  if (KARAOKE_PATTERN.test(combined)) score -= 50;

  const durationSeconds = parseYoutubeDurationSeconds(item.contentDetails?.duration);
  if (durationMs && durationMs > 0 && durationSeconds) {
    const target = Math.round(durationMs / 1000);
    const delta = Math.abs(durationSeconds - target);
    if (delta <= 7) score += 30;
    else if (delta <= 20) score += 12;
    else if (delta > 90) score -= 15;
  }

  return score;
}

export function pickBestYoutubeSearchItem(
  items: YoutubeApiItem[],
  artist: string,
  title: string,
  durationMs?: number | null
): YoutubeApiItem | undefined {
  const ranked = items
    .filter((item) => item.id?.videoId && youtubeVideoId(`https://youtu.be/${item.id.videoId}`))
    .map((item) => ({ item, score: scoreYoutubeSearchCandidate(item, artist, title, durationMs) }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best || best.score < 20) return undefined;
  return best.item;
}

export function parseYoutubeSearchResponse(body: unknown): YoutubeApiItem[] {
  if (!body || typeof body !== "object") return [];
  const items = (body as { items?: unknown }).items;
  return Array.isArray(items) ? (items as YoutubeApiItem[]) : [];
}

function watchUrlForVideoId(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

function readYoutubeApiKey(): string | undefined {
  const key = process.env.YOUTUBE_API_KEY?.trim();
  return key || undefined;
}

export function trackAlreadyHasYoutubeVideo(youtubeUrl?: string, listenUrl?: string): boolean {
  return Boolean(youtubeVideoId(youtubeUrl ?? "") || youtubeVideoId(listenUrl ?? ""));
}

export async function findYoutubeVideoForRecording(
  input: YoutubeLookupInput,
  signal?: AbortSignal
): Promise<YoutubeLookupResult> {
  const fallbackSearch = buildYoutubeSearchUrl(input.title, input.artist);

  const query = buildYoutubeDataSearchQuery(input.title, input.artist);
  const apiKey = readYoutubeApiKey();
  if (!query || !apiKey) return { kind: "search_fallback", searchUrl: fallbackSearch };

  const cacheKey = JSON.stringify([input.musicbrainzId?.trim(), input.title.trim(), input.artist.trim(), input.durationMs ?? null]);
  const cached = cache.get(cacheKey);
  const cachedVideoId = cached && youtubeVideoId(cached);
  if (cached && cachedVideoId) return { kind: "video", watchUrl: cached, videoId: cachedVideoId };

  const url = new URL(YOUTUBE_SEARCH_URL);
  url.search = new URLSearchParams({
    part: "snippet",
    type: "video",
    videoEmbeddable: "true",
    maxResults: String(MAX_RESULTS),
    q: query,
    key: apiKey,
  }).toString();

  try {
    const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    const lookupSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchWithTimeout(url, { signal: lookupSignal }, LOOKUP_TIMEOUT_MS);
    if (!response.ok) return { kind: "search_fallback", searchUrl: fallbackSearch };

    const items = parseYoutubeSearchResponse(await response.json());
    const videoIds = items.flatMap((item) => {
      const id = item.id?.videoId;
      return id && youtubeVideoId(`https://youtu.be/${id}`) ? [id] : [];
    });
    if (input.durationMs && videoIds.length) {
      const detailsUrl = new URL(YOUTUBE_VIDEOS_URL);
      detailsUrl.search = new URLSearchParams({
        part: "contentDetails",
        id: videoIds.join(","),
        key: apiKey,
      }).toString();
      const details = await fetchWithTimeout(detailsUrl, { signal: lookupSignal }, LOOKUP_TIMEOUT_MS)
        .then((result) => result.ok ? result.json() : null)
        .catch(() => null) as { items?: { id: string; contentDetails?: YoutubeApiItem["contentDetails"] }[] } | null;
      const byId = new Map(details?.items?.map((item) => [item.id, item.contentDetails]));
      for (const item of items) {
        if (item.id?.videoId) item.contentDetails = byId.get(item.id.videoId);
      }
    }
    const best = pickBestYoutubeSearchItem(items, input.artist, input.title, input.durationMs);
    const videoId = best?.id?.videoId;
    if (!videoId) return { kind: "search_fallback", searchUrl: fallbackSearch };

    const watchUrl = watchUrlForVideoId(videoId);
    rememberCache(cacheKey, watchUrl);
    return { kind: "video", watchUrl, videoId };
  } catch {
    return { kind: "search_fallback", searchUrl: fallbackSearch };
  }
}

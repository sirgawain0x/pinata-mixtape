import { getCurrentCreator } from "../../../../lib/auth";
import { clientLimiterKey, rateLimitHit } from "../../../../lib/rate-limit";
import { searchYoutubeSongs } from "../../../../lib/youtube-data-lookup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const creator = await getCurrentCreator();
  const key = creator
    ? `youtube-search:creator:${creator.id}`
    : clientLimiterKey(request, "youtube-search");
  const maxRequests = creator ? 20 : 6;
  if (!rateLimitHit(key, maxRequests, 60_000)) {
    return Response.json(
      { error: "Too many YouTube searches. Please wait a moment and try again.", results: [], configured: true },
      { status: 429 }
    );
  }

  const url = new URL(request.url);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 160);
  if (query.length < 2) {
    return Response.json(
      { error: "Enter at least 2 characters to search YouTube.", results: [], configured: true },
      { status: 400 }
    );
  }

  const limitParam = Number(url.searchParams.get("limit") ?? 6);
  const limit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.floor(limitParam), 1), 10) : 6;

  try {
    const result = await searchYoutubeSongs(query, { limit, signal: request.signal });
    if (!result.configured) {
      return Response.json(
        {
          results: [],
          configured: false,
          error: "YouTube search is not configured on the server yet. Paste a YouTube URL directly or use MusicBrainz.",
        },
        { status: 503 }
      );
    }
    if (result.upstreamError) {
      const status = result.upstreamError.reason === "quotaExceeded" ? 429 : 502;
      return Response.json(
        {
          results: [],
          configured: true,
          upstreamStatus: result.upstreamError.status,
          upstreamReason: result.upstreamError.reason,
          error: "YouTube search failed upstream. Try again or paste a YouTube URL.",
        },
        { status }
      );
    }
    return Response.json(result);
  } catch {
    return Response.json(
      { results: [], configured: true, error: "YouTube search failed. Try again or paste a YouTube URL." },
      { status: 502 }
    );
  }
}

import { cookies } from "next/headers";
import { isAiGatewayConfigured, isDirectAiGatewayConfigured } from "../../../../lib/ai-gateway";
import { getCurrentCreator } from "../../../../lib/auth";
import { isHermesMixtapeConfigured, runHermesMixtapeChat } from "../../../../lib/hermes-mixtape";
import { listMixes, listSongs, seedMixes } from "../../../../lib/mixtapes";
import {
  AI_GATEWAY_TIMEOUT_MS,
  createPlaylistDraft,
  playlistConversationSchema,
} from "../../../../lib/playlist-agent";
import { clientLimiterKey, rateLimitHit } from "../../../../lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const AGENT_OVERALL_DEADLINE_MS = 50_000;
const GUEST_COOKIE = "mixtape_guest_id";
const GUEST_TTL_SECONDS = 60 * 60 * 24 * 30;

function isTimeoutError(error: unknown): boolean {
  const name = (error as Error | undefined)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

async function resolveAgentIdentity(creator: { id: number; walletAddress: string } | null) {
  if (creator) {
    return { user: `creator:${creator.walletAddress.toLowerCase()}`, newGuestId: null };
  }
  const store = await cookies();
  const existing = store.get(GUEST_COOKIE)?.value?.trim();
  const validExisting = existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing) ? existing : null;
  const guestId = validExisting ?? crypto.randomUUID();
  return { user: `mixtape-guest:${guestId}`, newGuestId: validExisting ? null : guestId };
}

export async function POST(request: Request) {
  const deadlineAt = Date.now() + AGENT_OVERALL_DEADLINE_MS;
  const overallSignal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(AGENT_OVERALL_DEADLINE_MS),
  ]);

  const creator = await getCurrentCreator();
  const limitKey = creator
    ? `agent-chat:creator:${creator.id}`
    : clientLimiterKey(request, "agent-chat-public");
  const maxRequests = creator ? 20 : 10;
  if (!rateLimitHit(limitKey, maxRequests, 60_000)) {
    return Response.json({ error: "Please wait a moment before sending another message." }, { status: 429 });
  }

  const raw = await request.text();
  if (raw.length > 24_000) {
    return Response.json({ error: "Conversation is too long. Start a new chat." }, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Invalid conversation payload." }, { status: 400 });
  }

  const parsed = playlistConversationSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: "Send a conversation of up to 16 short messages." }, { status: 400 });
  }

  await seedMixes();
  const latestQuery = parsed.data.messages.at(-1)?.content.slice(0, 120) ?? "";
  const [matchedMixes, matchedSongs] = await Promise.all([
    listMixes(latestQuery, { publicOnly: true, limit: 5, excludeEmpty: true }),
    listSongs(latestQuery, 6, { publicOnly: true }),
  ]);

  const identity = await resolveAgentIdentity(creator);
  const previousDraft = parsed.data.previousDraft ?? null;
  const compactMixes = matchedMixes.map((mix) => ({
    id: mix.id,
    slug: mix.slug,
    title: mix.title,
    genre: mix.genre,
    trackCount: mix.tracks.length,
  }));

  const appendGuestCookie = (res: Response) => {
    if (identity.newGuestId) {
      res.headers.append(
        "Set-Cookie",
        `${GUEST_COOKIE}=${identity.newGuestId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${GUEST_TTL_SECONDS}${
          process.env.NODE_ENV === "production" ? "; Secure" : ""
        }`
      );
    }
    return res;
  };

  if (!isAiGatewayConfigured()) {
    return appendGuestCookie(
      Response.json(
        {
          reply:
            matchedMixes.length || matchedSongs.length
              ? `Mixtape Agent is offline right now, so here are matching playlists and tracks from the catalog.`
              : "Mixtape Agent is temporarily unavailable. Try searching YouTube directly in the editor.",
          draft: null,
          matchedMixes: compactMixes,
          tracks: matchedSongs,
          agent: "catalog-fallback",
        },
        { status: 503 }
      )
    );
  }

  if (overallSignal.aborted) {
    return appendGuestCookie(
      Response.json(
        {
          error: "Mixtape Agent timed out. Please try a shorter request or search YouTube directly.",
          matchedMixes: compactMixes,
          tracks: matchedSongs,
        },
        { status: 504 }
      )
    );
  }

  const remainingTimeoutMs = () =>
    Math.min(AI_GATEWAY_TIMEOUT_MS, Math.max(1_000, deadlineAt - Date.now()));
  const defaultCreatorName = creator?.displayName?.trim() || undefined;

  try {
    if (isHermesMixtapeConfigured()) {
      try {
        const result = await runHermesMixtapeChat(
          parsed.data.messages,
          {
            mixes: matchedMixes.map((mix) => ({
              id: mix.id,
              slug: mix.slug,
              title: mix.title,
              genre: mix.genre,
              tracks: mix.tracks.map((t) => ({ title: t.title, artist: t.artist })),
            })),
            songs: matchedSongs.map((s) => ({
              id: s.id,
              title: s.title,
              artist: s.artist,
              youtubeUrl: s.youtubeUrl,
            })),
          },
          { signal: overallSignal, user: identity.user, previousDraft, defaultCreatorName }
        );
        return appendGuestCookie(
          Response.json({
            ...result,
            matchedMixes: compactMixes,
            agent: "mixtape-agent",
          })
        );
      } catch (hermesError) {
        if (overallSignal.aborted || !isDirectAiGatewayConfigured()) {
          throw hermesError;
        }
        console.warn("[mixtape-agent] falling back to AI Gateway", {
          reason: isTimeoutError(hermesError) ? "timeout" : "upstream_error",
        });
        const fallback = await createPlaylistDraft(
          parsed.data.messages,
          overallSignal,
          previousDraft,
          { timeoutMs: remainingTimeoutMs(), defaultCreatorName }
        );
        return appendGuestCookie(
          Response.json({
            reply: fallback.reply,
            draft: fallback.draft,
            tracks: fallback.draft?.tracks ?? [],
            matchedMixes: compactMixes,
            agent: "ai-gateway-fallback",
          })
        );
      }
    }

    const fallback = await createPlaylistDraft(
      parsed.data.messages,
      overallSignal,
      previousDraft,
      { timeoutMs: remainingTimeoutMs(), defaultCreatorName }
    );
    return appendGuestCookie(
      Response.json({
        reply: fallback.reply,
        draft: fallback.draft,
        tracks: fallback.draft?.tracks ?? [],
        matchedMixes: compactMixes,
        agent: "ai-gateway",
      })
    );
  } catch (error) {
    const timedOut = isTimeoutError(error) || overallSignal.aborted;
    return appendGuestCookie(
      Response.json(
        {
          error: timedOut
            ? "Mixtape Agent timed out. Please try a shorter request or search YouTube directly."
            : "Mixtape Agent could not finish this request. Please try again.",
          matchedMixes: compactMixes,
          tracks: matchedSongs,
        },
        { status: timedOut ? 504 : 502 }
      )
    );
  }
}

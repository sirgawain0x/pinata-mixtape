import { cookies } from "next/headers";
import { isAiGatewayConfigured, isDirectAiGatewayConfigured } from "../../../../lib/ai-gateway";
import { getCurrentCreator } from "../../../../lib/auth";
import { createHermesPlaylistDraft, isHermesMixtapeConfigured } from "../../../../lib/hermes-mixtape";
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
    return { user: `creator:${creator.walletAddress.toLowerCase()}`, isGuest: false, newGuestId: null };
  }
  const store = await cookies();
  const existing = store.get(GUEST_COOKIE)?.value?.trim();
  const validExisting = existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing) ? existing : null;
  const guestId = validExisting ?? crypto.randomUUID();
  return {
    user: `mixtape-guest:${guestId}`,
    isGuest: true,
    newGuestId: validExisting ? null : guestId,
  };
}

export async function POST(request: Request) {
  const deadlineAt = Date.now() + AGENT_OVERALL_DEADLINE_MS;
  const overallSignal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(AGENT_OVERALL_DEADLINE_MS),
  ]);

  const creator = await getCurrentCreator();
  const limitKey = creator
    ? `playlist-agent:${creator.id}`
    : clientLimiterKey(request, "playlist-agent-public");
  const maxRequests = creator ? 12 : 6;
  if (!rateLimitHit(limitKey, maxRequests, 60_000)) {
    return Response.json({ error: "Please wait a moment before asking again." }, { status: 429 });
  }

  const raw = await request.text();
  if (raw.length > 24_000) {
    return Response.json({ error: "Conversation is too long. Start a new playlist." }, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Invalid conversation." }, { status: 400 });
  }
  const parsed = playlistConversationSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: "Send a conversation of up to 16 short messages." }, { status: 400 });
  }
  if (!isAiGatewayConfigured()) {
    return Response.json(
      { error: "The assistant is unavailable right now. You can create your playlist with the form below." },
      { status: 503 }
    );
  }

  const identity = await resolveAgentIdentity(creator);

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

  if (overallSignal.aborted) {
    return appendGuestCookie(
      Response.json(
        { error: "The assistant timed out. Try again or continue with the form." },
        { status: 504 }
      )
    );
  }

  const remainingTimeoutMs = () =>
    Math.min(AI_GATEWAY_TIMEOUT_MS, Math.max(1_000, deadlineAt - Date.now()));
  const defaultCreatorName = creator?.displayName?.trim() || undefined;

  try {
    const previousDraft = parsed.data.previousDraft ?? null;
    if (isHermesMixtapeConfigured()) {
      try {
        const result = await createHermesPlaylistDraft(
          parsed.data.messages,
          overallSignal,
          previousDraft,
          { user: identity.user, defaultCreatorName }
        );
        return appendGuestCookie(Response.json({ ...result, agent: "mixtape-agent" }));
      } catch (hermesError) {
        if (overallSignal.aborted || !isDirectAiGatewayConfigured()) {
          throw hermesError;
        }
        console.warn("[playlist-agent] falling back to AI Gateway", {
          reason: isTimeoutError(hermesError) ? "timeout" : "upstream_error",
        });
        const fallback = await createPlaylistDraft(
          parsed.data.messages,
          overallSignal,
          previousDraft,
          { timeoutMs: remainingTimeoutMs(), defaultCreatorName }
        );
        return appendGuestCookie(Response.json({ ...fallback, agent: "ai-gateway-fallback" }));
      }
    }

    const result = await createPlaylistDraft(
      parsed.data.messages,
      overallSignal,
      previousDraft,
      { timeoutMs: remainingTimeoutMs(), defaultCreatorName }
    );
    return appendGuestCookie(Response.json({ ...result, agent: "ai-gateway" }));
  } catch (error) {
    const timedOut = isTimeoutError(error) || overallSignal.aborted;
    return appendGuestCookie(
      Response.json(
        {
          error: timedOut
            ? "The assistant timed out. Try again or continue with the form."
            : "The assistant could not finish this request. Try again or continue with the form.",
        },
        { status: timedOut ? 504 : 502 }
      )
    );
  }
}

import { cookies } from "next/headers";
import { isAiGatewayConfigured } from "../../../../lib/ai-gateway";
import { getCurrentCreator } from "../../../../lib/auth";
import { createHermesPlaylistDraft, isHermesMixtapeConfigured } from "../../../../lib/hermes-mixtape";
import { createPlaylistDraft, playlistConversationSchema } from "../../../../lib/playlist-agent";
import { clientLimiterKey, rateLimitHit } from "../../../../lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const GUEST_COOKIE = "mixtape_guest_id";
const GUEST_TTL_SECONDS = 60 * 60 * 24 * 30;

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
  try {
    const previousDraft = parsed.data.previousDraft ?? null;
    const result = isHermesMixtapeConfigured()
      ? await createHermesPlaylistDraft(parsed.data.messages, request.signal, previousDraft, {
          user: identity.user,
        })
      : await createPlaylistDraft(parsed.data.messages, request.signal, previousDraft);

    const response = Response.json({ ...result, agent: isHermesMixtapeConfigured() ? "mixtape-agent" : "ai-gateway" });
    if (identity.newGuestId) {
      response.headers.append(
        "Set-Cookie",
        `${GUEST_COOKIE}=${identity.newGuestId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${GUEST_TTL_SECONDS}${
          process.env.NODE_ENV === "production" ? "; Secure" : ""
        }`
      );
    }
    return response;
  } catch {
    // Provider errors can contain request details. Keep them out of the public response.
    return Response.json(
      { error: "The assistant could not finish this request. Try again or continue with the form." },
      { status: 502 }
    );
  }
}

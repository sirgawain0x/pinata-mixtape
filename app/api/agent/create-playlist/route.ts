import { withPlaylistUsage } from "../../../../lib/playlist-usage";
import { isAiGatewayConfigured, isDirectAiGatewayConfigured } from "../../../../lib/ai-gateway";
import { getCurrentCreator } from "../../../../lib/auth";
import { createHermesPlaylistDraft, isHermesMixtapeConfigured } from "../../../../lib/hermes-mixtape";
import {
  AI_GATEWAY_TIMEOUT_MS,
  createPlaylistDraft,
  playlistConversationSchema,
} from "../../../../lib/playlist-agent";
import { rateLimitHit } from "../../../../lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const AGENT_OVERALL_DEADLINE_MS = 50_000;
function isTimeoutError(error: unknown): boolean {
  const name = (error as Error | undefined)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

export async function POST(request: Request) {
  const deadlineAt = Date.now() + AGENT_OVERALL_DEADLINE_MS;
  const overallSignal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(AGENT_OVERALL_DEADLINE_MS),
  ]);

  const creator = await getCurrentCreator();
  if (!creator) return Response.json({ error: "Sign in to use playlist AI." }, { status: 401 });
  const limitKey = `playlist-agent:${creator.id}`;
  const maxRequests = 12;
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

  const user = `creator:${creator.walletAddress.toLowerCase()}`;

  if (overallSignal.aborted) {
    return Response.json(
        { error: "The assistant timed out. Try again or continue with the form." },
        { status: 504 }
      );
  }

  const remainingTimeoutMs = () =>
    Math.min(AI_GATEWAY_TIMEOUT_MS, Math.max(1_000, deadlineAt - Date.now()));
  const defaultCreatorName = creator?.displayName?.trim() || undefined;

  return withPlaylistUsage(creator.id, async () => {
    try {
      const previousDraft = parsed.data.previousDraft ?? null;
      if (isHermesMixtapeConfigured()) {
        try {
          const result = await createHermesPlaylistDraft(
            parsed.data.messages,
            overallSignal,
            previousDraft,
            { user, defaultCreatorName }
          );
          return Response.json({ ...result, agent: "mixtape-agent" });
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
          return Response.json({ ...fallback, agent: "ai-gateway-fallback" });
        }
      }

      const result = await createPlaylistDraft(
        parsed.data.messages,
        overallSignal,
        previousDraft,
        { timeoutMs: remainingTimeoutMs(), defaultCreatorName }
      );
      return Response.json({ ...result, agent: "ai-gateway" });
    } catch (error) {
      const timedOut = isTimeoutError(error) || overallSignal.aborted;
      return Response.json(
          {
            error: timedOut
              ? "The assistant timed out. Try again or continue with the form."
              : "The assistant could not finish this request. Try again or continue with the form.",
          },
          { status: timedOut ? 504 : 502 }
        );
    }
  });
}

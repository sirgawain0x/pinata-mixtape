import { getCurrentCreator } from "../../../lib/auth";
import { canViewMix } from "../../../lib/mixtape-access";
import { getMix } from "../../../lib/mixtapes";
import { createPartySession } from "../../../lib/party-sessions";
import { clientLimiterKey, rateLimitHit } from "../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  const ipKey = clientLimiterKey(request);
  if (!rateLimitHit(`party:create:${ipKey}`, 20, 5 * 60 * 1000)) {
    return Response.json(
      { error: "Too many TV sessions created recently. Try again shortly." },
      { status: 429, headers: NO_STORE_HEADERS }
    );
  }

  const body = await request.json().catch(() => null);
  const mixId = Number(body?.mixId);
  if (!Number.isSafeInteger(mixId) || mixId < 1) {
    return Response.json(
      { error: "A valid mixId is required." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const mix = await getMix(mixId);
  if (!mix) {
    return Response.json(
      { error: "Mix not found." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  if (!mix.isPublic) {
    const creator = await getCurrentCreator();
    if (!canViewMix(mix, creator?.id ?? null)) {
      return Response.json(
        { error: "Mix not found." },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }
  }

  const session = await createPartySession(mix.id);
  return Response.json(session, { status: 201, headers: NO_STORE_HEADERS });
}

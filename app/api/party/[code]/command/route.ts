import {
  normalizePartyCode,
  partyCommandSchema,
  sendPartyCommand
} from "../../../../../lib/party-sessions";
import { clientLimiterKey, rateLimitHit } from "../../../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

type Context = {
  params: Promise<{ code: string }>;
};

export async function POST(request: Request, context: Context) {
  const { code } = await context.params;
  const normalized = normalizePartyCode(code);
  const ipKey = clientLimiterKey(request);

  if (!rateLimitHit(`party:cmd:${ipKey}:${normalized || "invalid"}`, 90, 60 * 1000)) {
    return Response.json(
      { error: "Slow down a little — too many remote commands." },
      { status: 429, headers: NO_STORE_HEADERS }
    );
  }

  const remoteToken = request.headers.get("x-party-token")?.trim() ?? "";
  if (!remoteToken) {
    return Response.json(
      { error: "Remote token required." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const body = await request.json().catch(() => null);
  const parsed = partyCommandSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid remote command." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const result = await sendPartyCommand(normalized, remoteToken, parsed.data);
  if (result.status === "not_found") {
    return Response.json(
      { error: "TV session not found or expired." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  if (result.status === "unauthorized") {
    return Response.json(
      { error: "This phone is no longer paired with the TV." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  return Response.json({ state: result.state }, { headers: NO_STORE_HEADERS });
}

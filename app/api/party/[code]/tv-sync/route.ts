import {
  normalizePartyCode,
  partyTvSyncSchema,
  syncPartyTv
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

  if (!rateLimitHit(`party:sync:${ipKey}:${normalized || "invalid"}`, 120, 60 * 1000)) {
    return Response.json(
      { error: "Too many TV sync requests." },
      { status: 429, headers: NO_STORE_HEADERS }
    );
  }

  const tvSecret = request.headers.get("x-party-tv-secret")?.trim() ?? "";
  if (!tvSecret) {
    return Response.json(
      { error: "TV secret required." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  const body = await request.json().catch(() => null);
  const parsed = partyTvSyncSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: "Invalid TV sync payload." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const result = await syncPartyTv(normalized, tvSecret, parsed.data);
  if (result.status === "not_found") {
    return Response.json(
      { error: "TV session not found or expired." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  if (result.status === "unauthorized") {
    return Response.json(
      { error: "Invalid TV secret." },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }

  return Response.json(
    {
      commandSeq: result.commandSeq,
      lastCommand: result.lastCommand,
      lastCommandPayload: result.lastCommandPayload,
      commands: result.commands,
      remoteConnected: result.remoteConnected,
      pairingOpen: result.pairingOpen,
      pairingOpenUntil: result.pairingOpenUntil,
      expiresAt: result.expiresAt
    },
    { headers: NO_STORE_HEADERS }
  );
}

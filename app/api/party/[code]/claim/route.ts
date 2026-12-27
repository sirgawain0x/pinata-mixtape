import { getMix } from "../../../../../lib/mixtapes";
import { claimPartyRemote, formatPartyCode, normalizePartyCode } from "../../../../../lib/party-sessions";
import { clientLimiterKey, rateLimitHit } from "../../../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

type Context = {
  params: Promise<{ code: string }>;
};

export async function POST(request: Request, context: Context) {
  const ipKey = clientLimiterKey(request);
  if (!rateLimitHit(`party:claim:${ipKey}`, 10, 5 * 60 * 1000)) {
    return Response.json(
      { error: "Too many pairing attempts. Wait a few minutes and try again." },
      { status: 429, headers: NO_STORE_HEADERS }
    );
  }

  const { code } = await context.params;
  const normalized = normalizePartyCode(code);
  if (!normalized) {
    return Response.json(
      { error: "Enter a valid 6-character TV code." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const result = await claimPartyRemote(normalized);
  if (result.status === "not_found") {
    return Response.json(
      { error: "TV session not found or expired." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }
  if (result.status === "pairing_closed") {
    return Response.json(
      { error: "Pairing window is closed. Tap Pair Phone Remote on the TV to reopen it." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  const mix = await getMix(result.mixId);
  if (!mix) {
    return Response.json(
      { error: "Mix not found." },
      { status: 404, headers: NO_STORE_HEADERS }
    );
  }

  return Response.json(
    {
      code: normalized,
      formattedCode: formatPartyCode(normalized),
      remoteToken: result.remoteToken,
      mix,
      state: result.state
    },
    { headers: NO_STORE_HEADERS }
  );
}

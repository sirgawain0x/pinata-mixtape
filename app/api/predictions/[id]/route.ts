import type { Hex } from "viem";
import { getUsdcPredictionDetail } from "../../../../lib/reality-predictions-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const trimmed = (id || "").trim();
  if (!/^0x[a-fA-F0-9]{64}$/.test(trimmed)) {
    return Response.json(
      { error: "Invalid Reality.eth question ID (expected 32-byte 0x hex)." },
      { status: 400 },
    );
  }

  const { market, answers } = await getUsdcPredictionDetail(trimmed as Hex);
  if (!market) {
    return Response.json(
      { error: "Prediction market not found on Base USDC Reality.eth." },
      { status: 404 },
    );
  }

  return Response.json(
    { market, answers },
    { headers: { "Cache-Control": "no-store" } },
  );
}

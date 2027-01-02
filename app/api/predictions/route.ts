import {
  getRealityUsdcArbitrator,
  REALITY_USDC_ADDRESS,
  USDC_BOND_TIERS,
} from "../../../lib/reality-predictions";
import { listUsdcPredictions } from "../../../lib/reality-predictions-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const limitRaw = Number(searchParams.get("limit") ?? 30);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 30;
  const scope = searchParams.get("scope") === "all" ? "all" : "creative";

  const { markets, source, available } = await listUsdcPredictions({
    limit,
    onlyCanonicalArbitrator: scope === "creative",
  });

  return Response.json(
    {
      markets,
      source,
      available,
      contract: REALITY_USDC_ADDRESS,
      arbitrator: getRealityUsdcArbitrator(),
      bondTiers: USDC_BOND_TIERS.map(({ id, label, rangeLabel, minBondUsdc, description }) => ({
        id,
        label,
        rangeLabel,
        minBondUsdc,
        description,
      })),
    },
    { status: available ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}

import type { Metadata } from "next";
import { getCurrentCreator } from "../../lib/auth";
import { listUsdcPredictions } from "../../lib/reality-predictions-server";
import PredictionsHub from "../components/PredictionsHub";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Prediction Markets",
  description:
    "Browse, create, and participate in shared Base USDC prediction markets on Reality.eth with Kleros arbitration across Creative Mixtape and Creative TV.",
};

export default async function PredictPage() {
  const [creator, { markets, available }] = await Promise.all([
    getCurrentCreator(),
    listUsdcPredictions({ limit: 40, onlyCanonicalArbitrator: true }),
  ]);

  return (
    <PredictionsHub
      initialMarkets={markets}
      initialMarketsAvailable={available}
      initialCreator={creator ? { address: creator.walletAddress } : null}
    />
  );
}

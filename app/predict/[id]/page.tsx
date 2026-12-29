import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { Hex } from "viem";
import { getCurrentCreator } from "../../../lib/auth";
import { getUsdcPredictionDetail } from "../../../lib/reality-predictions-server";
import PredictionDetailClient from "../../components/PredictionDetailClient";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ id: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  if (!/^0x[a-fA-F0-9]{64}$/.test(id)) {
    return { title: "Prediction Not Found" };
  }
  const { market } = await getUsdcPredictionDetail(id as Hex);
  return {
    title: market ? market.title : "Prediction Market",
    description: market
      ? `Base USDC prediction market on Reality.eth (${market.category})`
      : "Creative Platform Base USDC prediction market",
  };
}

export default async function PredictionDetailPage({ params }: Props) {
  const { id } = await params;
  if (!/^0x[a-fA-F0-9]{64}$/.test(id)) {
    notFound();
  }

  const [creator, { market, answers }] = await Promise.all([
    getCurrentCreator(),
    getUsdcPredictionDetail(id as Hex),
  ]);

  if (!market) {
    notFound();
  }

  return (
    <PredictionDetailClient
      initialMarket={market}
      initialAnswers={answers}
      initialCreator={creator ? { address: creator.walletAddress } : null}
    />
  );
}

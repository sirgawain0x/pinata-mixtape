import { getCurrentCreator } from "../../../../lib/auth";
import { treasuryAddress } from "../../../../lib/playlist-checkout";
import { hasCredit, remainingUses } from "../../../../lib/playlist-usage";

export async function GET() {
  const creator = await getCurrentCreator();
  if (!creator) return Response.json({ error: "Sign in first." }, { status: 401 });
  return Response.json({ remaining: await remainingUses(creator.id), credit: await hasCredit(creator.id), checkout: Boolean(treasuryAddress()), payer: creator.walletAddress }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

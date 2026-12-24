import { getCurrentCreator } from "../../../../lib/auth";
import { checkout, treasuryAddress } from "../../../../lib/playlist-checkout";
import { hasCredit, remainingUses } from "../../../../lib/playlist-usage";
import { rateLimitHit } from "../../../../lib/rate-limit";

export async function POST(request: Request) {
  const creator = await getCurrentCreator();
  if (!creator) return Response.json({error: "Sign in first."}, {status: 401});
  const treasury = treasuryAddress();
  if (!treasury) return Response.json({error: "Checkout is unavailable."}, {status: 503});
  if (!rateLimitHit("checkout:" + creator.id, 12, 60000)) {
    return Response.json({error: "Please wait a minute."}, {status: 429});
  }
  const body = await request.json().catch(() => null);
  try {
    if (body?.action === "quote") {
      if (await remainingUses(creator.id) !== 0 || await hasCredit(creator.id)) {
        return Response.json({error: "You have AI requests available. Reopen the editor."}, {status: 409});
      }
      return Response.json(await checkout(creator, treasury));
    }
    if (typeof body?.id === "string" && body.id.length === 36 &&
        typeof body.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(body.hash)) {
      if (await checkout(creator, treasury, {id: body.id, hash: body.hash})) {
        return Response.json({credit: await hasCredit(creator.id)});
      }
    }
    return Response.json({error: "Transfer did not match the order. Keep your receipt."}, {status: 409});
  } catch (error) {
    // Avoid logging RPC URLs, wallet data or credentials.
    const kind = error instanceof Error ? error.name : "Unknown";
    console.warn("Playlist checkout failed", { kind, quote: body?.action === "quote" });
    return Response.json({error: "Unable to confirm with Base. Please retry. (" + (/^[A-Za-z]+Error$/.test(kind) ? kind : "checkout") + ")"}, {status: 503});
  }
}

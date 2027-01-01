import { errorStatusAndPayload, resolveCoverCreator } from "../../../../lib/mixtape-cover/auth";
import {
  assertChainAllowed,
  assertCoverWalletAllowed,
  resolveActiveCoverChainId,
  SUBMITTED_CONFIRMATION_GRACE_SEC
} from "../../../../lib/mixtape-cover/config";
import {
  assertCoverRuntimeEnabled,
  listPendingSubmittedQuotes,
  listRecoverableCoverJobs,
  toCoverJobSummary
} from "../../../../lib/mixtape-cover/db";
import { reconcileExpiredCoverQuotes } from "../../../../lib/mixtape-cover/reconcile";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    await assertCoverRuntimeEnabled();
    const auth = await resolveCoverCreator(request);
    const chainId = resolveActiveCoverChainId();
    assertCoverWalletAllowed(auth.walletAddress, chainId);
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    try {
      const config = assertChainAllowed(chainId);
      await reconcileExpiredCoverQuotes({
        config,
        nowSec,
        onlyWalletAddress: auth.walletAddress,
        includeNonFinalReleasedForWallet: true,
        limit: 5
      });
    } catch {
      // Best-effort discovery on refresh; never block listing existing recoverable jobs.
    }

    const [rows, pendingQuotes] = await Promise.all([
      listRecoverableCoverJobs(auth.walletAddress, chainId, nowMs),
      listPendingSubmittedQuotes(
        auth.walletAddress,
        chainId,
        nowSec,
        SUBMITTED_CONFIRMATION_GRACE_SEC
      )
    ]);
    return Response.json(
      {
        walletAddress: auth.walletAddress,
        jobs: rows.map((row) => toCoverJobSummary(row, nowMs)),
        pendingQuotes
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    const { status, body } = errorStatusAndPayload(error, "Unable to load recoverable cover jobs.");
    return Response.json(body, { status });
  }
}

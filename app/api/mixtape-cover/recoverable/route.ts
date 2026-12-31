import { errorStatusAndPayload, resolveCoverCreator } from "../../../../lib/mixtape-cover/auth";
import {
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

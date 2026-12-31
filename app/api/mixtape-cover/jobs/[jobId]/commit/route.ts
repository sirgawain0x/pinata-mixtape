import { errorStatusAndPayload, resolveCoverCreator } from "../../../../../../lib/mixtape-cover/auth";
import {
  assertChainAllowed,
  assertCoverWalletAllowed,
  resolveActiveCoverChainId
} from "../../../../../../lib/mixtape-cover/config";
import {
  assertCoverRuntimeEnabled,
  getCoverJobForWallet
} from "../../../../../../lib/mixtape-cover/db";
import { commitCoverJobToGrove } from "../../../../../../lib/mixtape-cover/grove-commit";
import { rateLimitHit } from "../../../../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = {
  params: Promise<{ jobId: string }>;
};

export async function POST(request: Request, context: Context) {
  try {
    await assertCoverRuntimeEnabled();
    const auth = await resolveCoverCreator(request);
    assertCoverWalletAllowed(auth.walletAddress, resolveActiveCoverChainId());
    if (!rateLimitHit(`cover-commit:${auth.creator.id}`, 12, 60_000)) {
      return Response.json(
        { error: "Please wait a moment before saving again.", code: "RATE_LIMITED" },
        { status: 429 }
      );
    }

    const { jobId } = await context.params;
    const job = await getCoverJobForWallet(jobId, auth.walletAddress);
    if (!job) {
      return Response.json(
        { error: "Cover job not found.", code: "JOB_NOT_FOUND" },
        { status: 404 }
      );
    }

    const config = assertChainAllowed(job.chain_id);
    assertCoverWalletAllowed(auth.walletAddress, config.chainId);
    const outcome = await commitCoverJobToGrove({
      jobId: job.job_id,
      walletAddress: auth.walletAddress,
      commitLeaseTtlMs: config.commitLeaseTtlMs
    });

    if (!outcome.ok) {
      return Response.json(
        { error: outcome.error, code: outcome.code },
        { status: outcome.status }
      );
    }

    return Response.json(outcome.result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const { status, body } = errorStatusAndPayload(error, "Unable to save cover to Lens Grove.");
    return Response.json(body, { status });
  }
}

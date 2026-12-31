import { z } from "zod";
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
import { executeCoverJobGeneration } from "../../../../../../lib/mixtape-cover/runner";
import { rateLimitHit } from "../../../../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = {
  params: Promise<{ jobId: string }>;
};

const retrySchema = z.object({
  prompt: z.string().trim().min(3).max(1000).optional(),
  title: z.string().trim().max(120).optional()
});

export async function POST(request: Request, context: Context) {
  try {
    await assertCoverRuntimeEnabled();
    const auth = await resolveCoverCreator(request);
    assertCoverWalletAllowed(auth.walletAddress, resolveActiveCoverChainId());
    if (!rateLimitHit(`cover-retry:${auth.creator.id}`, 12, 60_000)) {
      return Response.json(
        { error: "Please wait a moment before retrying.", code: "RATE_LIMITED" },
        { status: 429 }
      );
    }

    const { jobId } = await context.params;
    const job = await getCoverJobForWallet(jobId, auth.walletAddress);
    if (!job) {
      return Response.json(
        { error: "Paid cover job not found.", code: "JOB_NOT_FOUND" },
        { status: 404 }
      );
    }

    const parsed = retrySchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) {
      return Response.json(
        { error: "Prompt must be between 3 and 1,000 characters.", code: "INVALID_INPUT" },
        { status: 400 }
      );
    }

    const config = assertChainAllowed(job.chain_id);
    assertCoverWalletAllowed(auth.walletAddress, config.chainId);
    const run = await executeCoverJobGeneration({
      jobId: job.job_id,
      walletAddress: auth.walletAddress,
      prompt: parsed.data.prompt,
      title: parsed.data.title,
      config
    });

    if (!run.ok) {
      return Response.json(
        {
          error: run.error,
          code: run.code,
          retryable: run.retryable,
          job: run.job
        },
        { status: run.status }
      );
    }

    return Response.json({ job: run.job }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const { status, body } = errorStatusAndPayload(error, "Unable to retry cover generation.");
    return Response.json(body, { status });
  }
}

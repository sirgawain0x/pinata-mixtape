import type { Hex } from "viem";
import { z } from "zod";
import { errorStatusAndPayload, resolveCoverCreator } from "../../../../lib/mixtape-cover/auth";
import {
  assertChainAllowed,
  assertCoverWalletAllowed,
  resolveActiveCoverChainId
} from "../../../../lib/mixtape-cover/config";
import { verifyOnChainCoverPayment } from "../../../../lib/mixtape-cover/crtvai-verifier";
import {
  assertCoverRuntimeEnabled,
  claimPaidCoverJob,
  getCoverQuoteForWallet
} from "../../../../lib/mixtape-cover/db";
import { executeCoverJobGeneration } from "../../../../lib/mixtape-cover/runner";
import { rateLimitHit } from "../../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const generateSchema = z.object({
  quoteId: z.string().uuid(),
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  prompt: z.string().trim().min(3).max(1000),
  title: z.string().trim().max(120).optional().default("")
});

export async function POST(request: Request) {
  try {
    await assertCoverRuntimeEnabled();
    const auth = await resolveCoverCreator(request);
    assertCoverWalletAllowed(auth.walletAddress, resolveActiveCoverChainId());
    if (!rateLimitHit(`cover-generate:${auth.creator.id}`, 15, 60_000)) {
      return Response.json(
        { error: "Please wait a moment before trying again.", code: "RATE_LIMITED" },
        { status: 429 }
      );
    }

    const parsed = generateSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(
        {
          error: "Provide a valid quoteId, txHash, and prompt (3–1,000 characters).",
          code: "INVALID_INPUT"
        },
        { status: 400 }
      );
    }

    const quote = await getCoverQuoteForWallet(parsed.data.quoteId, auth.walletAddress);
    if (!quote) {
      return Response.json(
        { error: "Payment quote not found for this wallet.", code: "QUOTE_NOT_FOUND" },
        { status: 404 }
      );
    }

    const config = assertChainAllowed(quote.chain_id);
    assertCoverWalletAllowed(auth.walletAddress, config.chainId);
    const verification = await verifyOnChainCoverPayment(
      config,
      quote,
      parsed.data.txHash as Hex
    );

    if (!verification.ok) {
      const status =
        verification.code === "PAYMENT_UNCONFIRMED"
          ? 202
          : verification.code === "TX_PREDATES_QUOTE" ||
              verification.code === "PAYMENT_EXPIRED" ||
              verification.code === "TRANSFER_NOT_FOUND" ||
              verification.code === "PAYMENT_TX_FAILED"
            ? 422
            : 409;
      return Response.json(
        { error: verification.message, code: verification.code },
        { status }
      );
    }

    const claim = await claimPaidCoverJob({
      quote,
      txHash: verification.txHash,
      logIndex: verification.logIndex,
      blockNumber: verification.blockNumber,
      blockTimeSec: verification.blockTimestampSec,
      prompt: parsed.data.prompt,
      title: parsed.data.title,
      maxRetries: config.maxRetries,
      maxUncertainTimeouts: config.maxUncertainTimeouts,
      maxPaidJobs: config.maxPaidJobs,
      allowOverCapacityRecovery: true
    });

    if (claim.outcome === "conflict") {
      return Response.json(
        { error: claim.message, code: claim.code },
        { status: 409 }
      );
    }

    const run = await executeCoverJobGeneration({
      jobId: claim.job.job_id,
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
    const { status, body } = errorStatusAndPayload(error, "Unable to verify payment or generate cover.");
    return Response.json(body, { status });
  }
}

import { z } from "zod";
import { errorStatusAndPayload, resolveCoverCreator } from "../../../../lib/mixtape-cover/auth";
import {
  assertChainAllowed,
  assertCoverWalletAllowed,
  resolveActiveCoverChainId,
  SUBMITTED_CONFIRMATION_GRACE_SEC
} from "../../../../lib/mixtape-cover/config";
import {
  fetchCoverQuoteChainState,
  fetchCoverWalletBalance
} from "../../../../lib/mixtape-cover/crtvai-verifier";
import {
  assertCoverRuntimeEnabled,
  getActiveReusableCoverQuote,
  getCoverPilotUsage,
  recordQuoteSubmittedTx,
  reserveAndCreateCoverQuote
} from "../../../../lib/mixtape-cover/db";
import { reconcileExpiredCoverQuotes } from "../../../../lib/mixtape-cover/reconcile";
import type { CoverQuoteResponse } from "../../../../lib/mixtape-cover/types";
import { rateLimitHit } from "../../../../lib/rate-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const submitTxSchema = z.object({
  quoteId: z.string().uuid(),
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  prompt: z.string().trim().max(1000).optional(),
  title: z.string().trim().max(120).optional()
});

export async function POST(request: Request) {
  try {
    await assertCoverRuntimeEnabled();
    const auth = await resolveCoverCreator(request);
    if (!rateLimitHit(`cover-quote:${auth.creator.id}`, 20, 60_000)) {
      return Response.json(
        { error: "Please wait a minute before requesting another quote.", code: "RATE_LIMITED" },
        { status: 429 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const requestedChainId =
      typeof body?.chainId === "number" && Number.isInteger(body.chainId)
        ? body.chainId
        : resolveActiveCoverChainId();

    const config = assertChainAllowed(requestedChainId);
    assertCoverWalletAllowed(auth.walletAddress, config.chainId);

    if (!process.env.GEMINI_API_KEY?.trim()) {
      return Response.json(
        { error: "Cover generation is currently unavailable.", code: "PROVIDER_NOT_CONFIGURED" },
        { status: 503 }
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const hasLimits = config.maxPaidJobs != null || config.maxGeminiCalls != null;

    // Check capacity/budget once upfront so we can reuse an active quote for this wallet
    // or reconcile expired quotes on-chain before rejecting for tight capacity.
    let usage = hasLimits
      ? await getCoverPilotUsage(
          config.chainId,
          nowSec,
          config.confirmationGraceSec,
          config.submittedConfirmationGraceSec
        )
      : null;

    if (
      usage &&
      config.maxGeminiCalls != null &&
      usage.geminiCallsCount >= config.maxGeminiCalls
    ) {
      return Response.json(
        {
          error: "Pilot Gemini spending limit reached. New cover payments are paused.",
          code: "GEMINI_SPEND_LIMIT_REACHED"
        },
        { status: 503 }
      );
    }

    const reusableQuote = await getActiveReusableCoverQuote({
      walletAddress: auth.walletAddress,
      chainId: config.chainId,
      tokenAddress: config.tokenAddress,
      treasuryAddress: config.treasuryAddress,
      nowSec
    });
    if (reusableQuote) {
      const balanceWei = await fetchCoverWalletBalance(config, auth.walletAddress);
      const reusedResponse: CoverQuoteResponse = {
        quoteId: reusableQuote.quote_id,
        walletAddress: auth.walletAddress,
        chainId: reusableQuote.chain_id,
        tokenAddress: config.tokenAddress,
        treasuryAddress: config.treasuryAddress,
        action: "generate",
        pricingMode: config.pricingMode,
        priceUsdcMicros: config.priceUsdcMicros,
        amountWei: reusableQuote.amount_wei,
        balanceWei: String(balanceWei),
        startBlock: reusableQuote.start_block,
        createdAtSec: reusableQuote.created_at_sec,
        expiresAtSec: reusableQuote.expires_at_sec
      };
      return Response.json(reusedResponse, { headers: { "Cache-Control": "no-store" } });
    }

    const capacityTight =
      usage != null &&
      config.maxPaidJobs != null &&
      usage.paidJobsCount +
        usage.pendingSubmittedQuotesCount +
        usage.activeUnsubmittedQuotesCount >=
        config.maxPaidJobs;

    if (usage && config.maxPaidJobs != null && usage.paidJobsCount >= config.maxPaidJobs) {
      return Response.json(
        {
          error:
            "Pilot limit reached. You can still recover, retry, or save your paid cover free.",
          code: "PILOT_LIMIT_REACHED"
        },
        { status: 409 }
      );
    }

    // Reconcile expired unreleased quotes on-chain before rejecting or issuing a new quote.
    const reconcileResult = await reconcileExpiredCoverQuotes({
      config,
      nowSec,
      ...(capacityTight
        ? { priorityWalletAddress: auth.walletAddress, limit: 5 }
        : { onlyWalletAddress: auth.walletAddress, limit: 3 })
    }).catch(() => null);

    if (reconcileResult && (reconcileResult.released > 0 || reconcileResult.recovered > 0) && hasLimits) {
      usage = await getCoverPilotUsage(
        config.chainId,
        nowSec,
        config.confirmationGraceSec,
        config.submittedConfirmationGraceSec
      );
    }

    if (usage && config.maxPaidJobs != null) {
      if (usage.paidJobsCount >= config.maxPaidJobs) {
        return Response.json(
          {
            error:
              "Pilot limit reached. You can still recover, retry, or save your paid cover free.",
            code: "PILOT_LIMIT_REACHED"
          },
          { status: 409 }
        );
      }
      if (usage.paidJobsCount + usage.pendingSubmittedQuotesCount >= config.maxPaidJobs) {
        return Response.json(
          {
            error:
              "A cover payment is pending or unresolved. It stays reserved until reconciled on-chain or manually cleared.",
            code: "PILOT_PAYMENT_PENDING"
          },
          { status: 409 }
        );
      }
      if (
        usage.paidJobsCount +
          usage.pendingSubmittedQuotesCount +
          usage.activeUnsubmittedQuotesCount >=
          config.maxPaidJobs
      ) {
        return Response.json(
          {
            error:
              "A pilot quote is already reserved. Expired or uncertain quotes stay locked until reconciled on-chain or manually cleared.",
            code: "PILOT_QUOTE_RESERVED"
          },
          { status: 409 }
        );
      }
    }

    const chainState = await fetchCoverQuoteChainState(config, auth.walletAddress);
    const createdAtSec = chainState.blockTimestampSec;
    const expiresAtSec = createdAtSec + config.quoteTtlSeconds;

    const reserved = await reserveAndCreateCoverQuote({
      creatorId: auth.creator.id,
      walletAddress: auth.walletAddress,
      chainId: config.chainId,
      tokenAddress: config.tokenAddress,
      treasuryAddress: config.treasuryAddress,
      amountWei: String(chainState.amountWei),
      startBlock: chainState.blockNumber,
      createdAtSec,
      expiresAtSec,
      maxPaidJobs: config.maxPaidJobs,
      maxGeminiCalls: config.maxGeminiCalls,
      confirmationGraceSec: config.confirmationGraceSec,
      submittedConfirmationGraceSec: config.submittedConfirmationGraceSec,
      nowSec
    });

    if (reserved.outcome === "blocked") {
      return Response.json(
        { error: reserved.message, code: reserved.code },
        { status: reserved.status }
      );
    }

    const quote = reserved.quote;

    const response: CoverQuoteResponse = {
      quoteId: quote.quote_id,
      walletAddress: auth.walletAddress,
      chainId: quote.chain_id,
      tokenAddress: config.tokenAddress,
      treasuryAddress: config.treasuryAddress,
      action: "generate",
      pricingMode: config.pricingMode,
      priceUsdcMicros: config.priceUsdcMicros,
      amountWei: quote.amount_wei,
      balanceWei: String(chainState.balanceWei),
      startBlock: quote.start_block,
      createdAtSec: quote.created_at_sec,
      expiresAtSec: quote.expires_at_sec
    };

    return Response.json(response, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const { status, body } = errorStatusAndPayload(error, "Unable to create cover quote.");
    return Response.json(body, { status });
  }
}

export async function PATCH(request: Request) {
  try {
    await assertCoverRuntimeEnabled();
    const auth = await resolveCoverCreator(request);
    assertCoverWalletAllowed(auth.walletAddress, resolveActiveCoverChainId());
    if (!rateLimitHit(`cover-quote-tx:${auth.creator.id}`, 30, 60_000)) {
      return Response.json(
        { error: "Please wait a moment.", code: "RATE_LIMITED" },
        { status: 429 }
      );
    }

    const parsed = submitTxSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(
        { error: "Valid quoteId and txHash are required.", code: "INVALID_INPUT" },
        { status: 400 }
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const { recorded, quote } = await recordQuoteSubmittedTx({
      quoteId: parsed.data.quoteId,
      walletAddress: auth.walletAddress,
      txHash: parsed.data.txHash,
      nowSec,
      prompt: parsed.data.prompt,
      title: parsed.data.title,
      graceSec: SUBMITTED_CONFIRMATION_GRACE_SEC
    });

    if (!quote) {
      return Response.json(
        { error: "Quote not found for this wallet.", code: "QUOTE_NOT_FOUND" },
        { status: 404 }
      );
    }

    return Response.json(
      {
        recorded,
        quoteId: quote.quote_id,
        submittedTxHash: quote.submitted_tx_hash,
        submittedAtSec: quote.submitted_at_sec
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    const { status, body } = errorStatusAndPayload(error, "Unable to record submitted transaction.");
    return Response.json(body, { status });
  }
}

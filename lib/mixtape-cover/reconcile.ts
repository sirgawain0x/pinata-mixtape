import type { ResolvedCoverChainConfig } from "./config";
import {
  FINAL_UNPAID_RELEASE_REASON,
  reconcileExpiredCoverQuoteOnChain,
  type MinimalReconciliationRpcClient
} from "./crtvai-verifier";
import {
  isPaymentReceiptAlreadyClaimed,
  listExpiredUnreleasedCoverQuotes,
  listNonFinalReleasedQuotesForWallet,
  markReleasedQuoteReconciledFinal,
  recordQuoteSubmittedTx,
  releaseCoverQuoteReservation,
  type CoverQuoteRow
} from "./db";

export type ReconcileExpiredQuotesSummary = {
  checked: number;
  released: number;
  recovered: number;
  pending: number;
  inconclusive: number;
};

/**
 * Reconciles expired, unreleased cover quotes against their bounded on-chain
 * payment window before ever releasing a reservation slot.
 * Optionally re-checks previously released non-final quotes for a wallet on
 * refresh so buyers who lost their transaction hash never miss recovery.
 */
export async function reconcileExpiredCoverQuotes(params: {
  config: ResolvedCoverChainConfig;
  nowSec?: number;
  priorityWalletAddress?: string;
  onlyWalletAddress?: string;
  includeNonFinalReleasedForWallet?: boolean;
  limit?: number;
  clientOverride?: MinimalReconciliationRpcClient;
  settleBufferSec?: number;
}): Promise<ReconcileExpiredQuotesSummary> {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const expiredQuotes = await listExpiredUnreleasedCoverQuotes({
    chainId: params.config.chainId,
    nowSec,
    priorityWalletAddress: params.priorityWalletAddress,
    onlyWalletAddress: params.onlyWalletAddress,
    limit: params.limit
  });

  const quotesToCheck = new Map<string, CoverQuoteRow>();
  for (const quote of expiredQuotes) {
    quotesToCheck.set(quote.quote_id, quote);
  }

  if (params.includeNonFinalReleasedForWallet && params.onlyWalletAddress) {
    const nonFinalReleased = await listNonFinalReleasedQuotesForWallet({
      walletAddress: params.onlyWalletAddress,
      chainId: params.config.chainId,
      finalReason: FINAL_UNPAID_RELEASE_REASON,
      limit: params.limit
    });
    for (const quote of nonFinalReleased) {
      if (!quotesToCheck.has(quote.quote_id)) {
        quotesToCheck.set(quote.quote_id, quote);
      }
    }
  }

  const summary: ReconcileExpiredQuotesSummary = {
    checked: quotesToCheck.size,
    released: 0,
    recovered: 0,
    pending: 0,
    inconclusive: 0
  };

  for (const quote of quotesToCheck.values()) {
    const wasAlreadyReleased = quote.reservation_released_at !== null;
    const result = await reconcileExpiredCoverQuoteOnChain({
      config: params.config,
      quote,
      isReceiptAlreadyClaimed: (txHash, logIndex) =>
        isPaymentReceiptAlreadyClaimed(params.config.chainId, txHash, logIndex),
      clientOverride: params.clientOverride,
      settleBufferSec: params.settleBufferSec
    });

    if (result.outcome === "payment_found") {
      await recordQuoteSubmittedTx({
        quoteId: quote.quote_id,
        walletAddress: quote.wallet_address,
        txHash: result.txHash,
        nowSec: result.blockTimestampSec,
        graceSec: params.config.submittedConfirmationGraceSec
      });
      summary.recovered++;
    } else if (result.outcome === "unpaid_verified") {
      if (wasAlreadyReleased) {
        await markReleasedQuoteReconciledFinal({
          quoteId: quote.quote_id,
          reason:
            result.reason === "reconciled_tx_reverted"
              ? "reconciled_tx_reverted"
              : FINAL_UNPAID_RELEASE_REASON
        });
      } else {
        const released = await releaseCoverQuoteReservation({
          quoteId: quote.quote_id,
          reason: result.reason
        });
        if (released) summary.released++;
      }
    } else if (result.outcome === "still_pending") {
      summary.pending++;
    } else {
      summary.inconclusive++;
    }
  }

  return summary;
}

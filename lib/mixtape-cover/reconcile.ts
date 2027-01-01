import type { ResolvedCoverChainConfig } from "./config";
import {
  reconcileExpiredCoverQuoteOnChain,
  type MinimalReconciliationRpcClient
} from "./crtvai-verifier";
import {
  isPaymentReceiptAlreadyClaimed,
  listExpiredUnreleasedCoverQuotes,
  recordQuoteSubmittedTx,
  releaseCoverQuoteReservation
} from "./db";

export type ReconcileExpiredQuotesSummary = {
  checked: number;
  released: number;
  recovered: number;
  pending: number;
  inconclusive: number;
};

/**
 * Reconciles expired, unreleased cover quotes against on-chain Base Transfer logs
 * before ever releasing a reservation slot. Any matching unclaimed payment is
 * persisted onto the quote so the user can recover it free without paying twice.
 */
export async function reconcileExpiredCoverQuotes(params: {
  config: ResolvedCoverChainConfig;
  nowSec?: number;
  priorityWalletAddress?: string;
  onlyWalletAddress?: string;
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

  const summary: ReconcileExpiredQuotesSummary = {
    checked: expiredQuotes.length,
    released: 0,
    recovered: 0,
    pending: 0,
    inconclusive: 0
  };

  for (const quote of expiredQuotes) {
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
      const released = await releaseCoverQuoteReservation({
        quoteId: quote.quote_id,
        reason: result.reason
      });
      if (released) summary.released++;
    } else if (result.outcome === "still_pending") {
      summary.pending++;
    } else {
      summary.inconclusive++;
    }
  }

  return summary;
}

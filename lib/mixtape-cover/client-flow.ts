import type {
  CoverApiErrorPayload,
  CoverJobSummary,
  PendingSubmittedQuote
} from "./types";

export type PendingCoverPayment = {
  quoteId: string;
  txHash: `0x${string}`;
  chainId: number;
  walletAddress: `0x${string}`;
  amountWei: string;
  prompt: string;
  title: string;
  createdAtMs: number;
};

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const TERMINAL_PAYMENT_ERROR_CODES = new Set([
  "PAYMENT_TX_FAILED",
  "TX_PREDATES_QUOTE",
  "PAYMENT_EXPIRED",
  "TRANSFER_NOT_FOUND",
  "TX_ALREADY_USED",
  "QUOTE_NOT_FOUND",
  "QUOTE_ALREADY_CLAIMED"
]);

/**
 * Exact case-insensitive wallet match only — never falls back to a different connected wallet.
 */
export function selectMatchingWalletForQuote<T extends { address: string }>(
  wallets: readonly T[],
  quotedWalletAddress: string
): T | null {
  const target = quotedWalletAddress.trim().toLowerCase();
  if (!target) return null;
  return wallets.find((wallet) => wallet.address.trim().toLowerCase() === target) ?? null;
}

export function pendingCoverStorageKey(walletAddress: string): string {
  return `mixtape:cover:pending:${walletAddress.trim().toLowerCase()}`;
}

export function readPendingCoverPayment(
  storage: StorageLike | null | undefined,
  walletAddress: string
): PendingCoverPayment | null {
  if (!storage || !walletAddress.trim()) return null;
  try {
    const raw = storage.getItem(pendingCoverStorageKey(walletAddress));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingCoverPayment>;
    if (
      typeof parsed?.quoteId !== "string" ||
      typeof parsed?.txHash !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(parsed.txHash) ||
      typeof parsed?.chainId !== "number" ||
      typeof parsed?.walletAddress !== "string" ||
      typeof parsed?.amountWei !== "string"
    ) {
      return null;
    }
    return {
      quoteId: parsed.quoteId,
      txHash: parsed.txHash as `0x${string}`,
      chainId: parsed.chainId,
      walletAddress: parsed.walletAddress as `0x${string}`,
      amountWei: parsed.amountWei,
      prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
      title: typeof parsed.title === "string" ? parsed.title : "",
      createdAtMs: typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : Date.now()
    };
  } catch {
    return null;
  }
}

export function writePendingCoverPayment(
  storage: StorageLike | null | undefined,
  pending: PendingCoverPayment
): void {
  if (!storage) return;
  try {
    storage.setItem(pendingCoverStorageKey(pending.walletAddress), JSON.stringify(pending));
  } catch {
    // Non-fatal if storage is unavailable/full.
  }
}

export function clearPendingCoverPayment(
  storage: StorageLike | null | undefined,
  walletAddress: string
): void {
  if (!storage || !walletAddress.trim()) return;
  try {
    storage.removeItem(pendingCoverStorageKey(walletAddress));
  } catch {
    // Non-fatal.
  }
}

/**
 * Reconciles browser-persisted pending payments against server-tracked quotes and jobs.
 * Once a quote/tx exists as a `mixtape_cover_jobs` row, it is handled via `existingJobs`.
 */
export function mergeRecoverablePendingPayment(params: {
  localPending: PendingCoverPayment | null;
  serverPendingQuotes: readonly PendingSubmittedQuote[];
  existingJobs: readonly CoverJobSummary[];
}): PendingCoverPayment | null {
  const jobQuoteIds = new Set(params.existingJobs.map((job) => job.quoteId));
  const jobTxHashes = new Set(params.existingJobs.map((job) => job.txHash.toLowerCase()));

  const unclaimedServer = params.serverPendingQuotes.find(
    (quote) =>
      !jobQuoteIds.has(quote.quoteId) &&
      !jobTxHashes.has(quote.txHash.toLowerCase())
  );

  if (unclaimedServer) {
    const localMatches =
      params.localPending &&
      (params.localPending.quoteId === unclaimedServer.quoteId ||
        params.localPending.txHash.toLowerCase() === unclaimedServer.txHash.toLowerCase());
    return {
      quoteId: unclaimedServer.quoteId,
      txHash: unclaimedServer.txHash,
      chainId: unclaimedServer.chainId,
      walletAddress: unclaimedServer.walletAddress,
      amountWei: unclaimedServer.amountWei,
      prompt:
        unclaimedServer.prompt ||
        (localMatches ? params.localPending!.prompt : ""),
      title:
        unclaimedServer.title ||
        (localMatches ? params.localPending!.title : ""),
      createdAtMs: unclaimedServer.submittedAtSec * 1000
    };
  }

  if (
    params.localPending &&
    !jobQuoteIds.has(params.localPending.quoteId) &&
    !jobTxHashes.has(params.localPending.txHash.toLowerCase())
  ) {
    return params.localPending;
  }

  return null;
}

export type GenerateOutcome =
  | {
      kind: "succeeded";
      clearPending: true;
      job: CoverJobSummary;
    }
  | {
      kind: "pending_confirmation";
      clearPending: false;
      message: string;
      job?: CoverJobSummary;
    }
  | {
      kind: "retryable_failure";
      clearPending: true;
      message: string;
      job: CoverJobSummary;
    }
  | {
      kind: "terminal_payment_error";
      clearPending: true;
      code: string;
      message: string;
    }
  | {
      kind: "transient_error";
      clearPending: false;
      code: string;
      message: string;
    };

/**
 * Classifies `/api/mixtape-cover/generate` responses so HTTP 202 (pending confirmation)
 * and transient errors can never be misreported as "Cover ready!" or lose a pending payment.
 */
export function classifyGenerateResponse(
  status: number,
  body: Partial<CoverApiErrorPayload> & { job?: CoverJobSummary }
): GenerateOutcome {
  if (status === 202) {
    return {
      kind: "pending_confirmation",
      clearPending: false,
      message:
        body.error ||
        "Your CRTVAI transfer is still confirming on-chain. Do not pay again — click Check pending payment shortly."
    };
  }

  if (status >= 200 && status < 300 && body.job) {
    if (body.job.status === "succeeded") {
      return {
        kind: "succeeded",
        clearPending: true,
        job: body.job
      };
    }
    return {
      kind: "pending_confirmation",
      clearPending: false,
      message: "Cover generation is still in progress. Check pending payment shortly.",
      job: body.job
    };
  }

  if (body.retryable && body.job) {
    return {
      kind: "retryable_failure",
      clearPending: true,
      message:
        body.error ||
        "Generation failed after payment. Retry free without paying CRTVAI again.",
      job: body.job
    };
  }

  const code = body.code || "UNKNOWN_ERROR";
  if (TERMINAL_PAYMENT_ERROR_CODES.has(code)) {
    return {
      kind: "terminal_payment_error",
      clearPending: true,
      code,
      message: body.error || "Payment could not be verified."
    };
  }

  return {
    kind: "transient_error",
    clearPending: false,
    code,
    message:
      body.error ||
      "Could not verify payment right now. Check pending payment to retry without paying again."
  };
}

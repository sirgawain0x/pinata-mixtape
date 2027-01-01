import type {
  CoverApiErrorPayload,
  CoverJobSummary,
  CoverQuoteResponse,
  PendingSubmittedQuote
} from "./types";

export type PendingPaymentStage = "initiating" | "calls_submitted" | "tx_submitted";

export type PendingCoverPayment = {
  stage: PendingPaymentStage;
  quoteId: string;
  chainId: number;
  walletAddress: `0x${string}`;
  amountWei: string;
  prompt: string;
  title: string;
  createdAtMs: number;
  expiresAtSec?: number;
  callsId?: `0x${string}`;
  txHash?: `0x${string}`;
};

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export class CoverStorageUnavailableError extends Error {
  readonly code = "STORAGE_UNAVAILABLE";

  constructor(
    message = "Browser storage is required to protect your CRTVAI payment across page refreshes. Enable storage and try again."
  ) {
    super(message);
    this.name = "CoverStorageUnavailableError";
  }
}

export class CoverPendingPaymentError extends Error {
  readonly code = "PENDING_PAYMENT_EXISTS";

  constructor(
    message = "A CRTVAI cover payment is already pending for this wallet. Check the pending payment before starting another."
  ) {
    super(message);
    this.name = "CoverPendingPaymentError";
  }
}

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const CALLS_ID_RE = /^0x[0-9a-fA-F]+$/;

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

export function isUserRejectedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
  if (err.code === 4001 || err.code === "ACTION_REJECTED" || err.cause?.code === 4001) {
    return true;
  }
  const msg = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return (
    msg.includes("user rejected") ||
    msg.includes("user denied") ||
    msg.includes("rejected the request") ||
    msg.includes("user cancelled") ||
    msg.includes("user canceled")
  );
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
      !parsed.quoteId ||
      typeof parsed?.chainId !== "number" ||
      typeof parsed?.walletAddress !== "string" ||
      !parsed.walletAddress ||
      typeof parsed?.amountWei !== "string" ||
      !parsed.amountWei
    ) {
      return null;
    }

    const validTxHash =
      typeof parsed.txHash === "string" && TX_HASH_RE.test(parsed.txHash)
        ? (parsed.txHash as `0x${string}`)
        : undefined;
    const validCallsId =
      typeof parsed.callsId === "string" && CALLS_ID_RE.test(parsed.callsId)
        ? (parsed.callsId as `0x${string}`)
        : undefined;

    // Backwards compatibility for pre-stage entries that stored txHash directly.
    const stage: PendingPaymentStage | null =
      parsed.stage === "initiating" ||
      parsed.stage === "calls_submitted" ||
      parsed.stage === "tx_submitted"
        ? parsed.stage
        : validTxHash
          ? "tx_submitted"
          : null;

    if (!stage) return null;
    if (stage === "tx_submitted" && !validTxHash) return null;
    if (stage === "calls_submitted" && !validCallsId) return null;

    return {
      stage,
      quoteId: parsed.quoteId,
      chainId: parsed.chainId,
      walletAddress: parsed.walletAddress as `0x${string}`,
      amountWei: parsed.amountWei,
      prompt: typeof parsed.prompt === "string" ? parsed.prompt : "",
      title: typeof parsed.title === "string" ? parsed.title : "",
      createdAtMs: typeof parsed.createdAtMs === "number" ? parsed.createdAtMs : Date.now(),
      ...(typeof parsed.expiresAtSec === "number" ? { expiresAtSec: parsed.expiresAtSec } : {}),
      ...(validCallsId ? { callsId: validCallsId } : {}),
      ...(validTxHash ? { txHash: validTxHash } : {})
    };
  } catch {
    return null;
  }
}

/**
 * Persists a pending payment record and verifies it via immediate read-back.
 * Fails closed before any wallet transaction if browser storage cannot durably persist it.
 */
export function writeVerifiedPendingCoverPayment(
  storage: StorageLike | null | undefined,
  pending: PendingCoverPayment
): void {
  if (!storage) {
    throw new CoverStorageUnavailableError();
  }
  const key = pendingCoverStorageKey(pending.walletAddress);
  try {
    storage.setItem(key, JSON.stringify(pending));
  } catch {
    throw new CoverStorageUnavailableError();
  }

  const readBack = readPendingCoverPayment(storage, pending.walletAddress);
  const callsMatch = pending.callsId ? readBack?.callsId === pending.callsId : true;
  const txMatch = pending.txHash
    ? readBack?.txHash?.toLowerCase() === pending.txHash.toLowerCase()
    : true;
  if (
    !readBack ||
    readBack.quoteId !== pending.quoteId ||
    readBack.stage !== pending.stage ||
    readBack.walletAddress.toLowerCase() !== pending.walletAddress.toLowerCase() ||
    !callsMatch ||
    !txMatch
  ) {
    throw new CoverStorageUnavailableError();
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
 * Blocks initiating a second payment while an earlier payment for this wallet is unresolved.
 */
export function assertNoUnresolvedPendingPayment(
  storage: StorageLike | null | undefined,
  walletAddress: string,
  allowQuoteId?: string
): void {
  const existing = readPendingCoverPayment(storage, walletAddress);
  if (existing && existing.quoteId !== allowQuoteId) {
    throw new CoverPendingPaymentError();
  }
}

/**
 * Reconciles browser-persisted pending payments against server-tracked quotes and jobs.
 * Preserves pre-hash `initiating` and `calls_submitted` states across refreshes.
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
        (params.localPending.txHash &&
          params.localPending.txHash.toLowerCase() === unclaimedServer.txHash.toLowerCase()));
    return {
      stage: "tx_submitted",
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
      createdAtMs: unclaimedServer.submittedAtSec * 1000,
      expiresAtSec: unclaimedServer.expiresAtSec,
      ...(localMatches && params.localPending!.callsId
        ? { callsId: params.localPending!.callsId }
        : {})
    };
  }

  if (params.localPending) {
    const matchesExistingJob =
      jobQuoteIds.has(params.localPending.quoteId) ||
      Boolean(
        params.localPending.txHash &&
          jobTxHashes.has(params.localPending.txHash.toLowerCase())
      );
    if (!matchesExistingJob) {
      return params.localPending;
    }
  }

  return null;
}

export type SmartWalletCallsClient = {
  requestAccount: (args: { creationHint: { accountType: "sma-b" } }) => Promise<{ address: string }>;
  sendCalls: (args: {
    account: `0x${string}`;
    calls: Array<{ to: `0x${string}`; data: `0x${string}` }>;
    capabilities?: { paymaster: { policyId: string } };
  }) => Promise<{ id: `0x${string}` }>;
  waitForCallsStatus: (args: { id: `0x${string}` }) => Promise<{
    status: string;
    receipts?: Array<{ transactionHash?: string }>;
  }>;
};

export type SmartWalletCoverPaymentResult =
  | { outcome: "tx_ready"; pending: PendingCoverPayment; txHash: `0x${string}` }
  | { outcome: "calls_pending"; pending: PendingCoverPayment; message: string }
  | { outcome: "failed"; message: string };

/**
 * Reuses PlaylistCheckout's pre-hash recovery pattern for Alchemy Smart Wallet cover payments:
 * 1. Blocks if any unresolved payment already exists in storage (cross-tab guard).
 * 2. Verifies exact smart-account address & quote expiry.
 * 3. Writes & verifies `stage: "initiating"` BEFORE calling `sendCalls`.
 * 4. Immediately writes & verifies `stage: "calls_submitted", callsId` AFTER `sendCalls`.
 * 5. On resume, skips `sendCalls` and calls `waitForCallsStatus({ id: callsId })` directly.
 */
const PAYMASTER_SPONSORSHIP_ERROR_RE =
  /sponsorship failed|erc20 capability is missing|policy\s+[^\s]+\s+is of type erc20/i;

function collectErrorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if (typeof current === "string") {
      parts.push(current);
      break;
    }
    if (typeof current === "object") {
      const rec = current as {
        message?: unknown;
        details?: unknown;
        shortMessage?: unknown;
        cause?: unknown;
      };
      if (typeof rec.message === "string") parts.push(rec.message);
      if (typeof rec.details === "string") parts.push(rec.details);
      if (typeof rec.shortMessage === "string") parts.push(rec.shortMessage);
      current = rec.cause;
    } else {
      break;
    }
  }
  return parts.join(" | ");
}

/**
 * Detects unambiguous pre-signing `wallet_prepareCalls` paymaster/sponsorship rejections
 * (e.g., an ERC20-type Alchemy Gas Manager policy invoked without an `erc20` capability)
 * so we can safely fall back to self-funded ETH gas with zero double-spend risk.
 */
export function isPaymasterSponsorshipPrepareError(error: unknown): boolean {
  const text = collectErrorText(error);
  if (!text) return false;
  if (PAYMASTER_SPONSORSHIP_ERROR_RE.test(text)) return true;
  return (
    /wallet_preparecalls/i.test(text) &&
    /paymasterservice|sponsorship/i.test(text)
  );
}

export async function submitOrResumeSmartWalletCoverPayment(params: {
  client: SmartWalletCallsClient;
  createFallbackClient?: () => Promise<SmartWalletCallsClient>;
  storage: StorageLike | null | undefined;
  walletAddress: `0x${string}`;
  paymasterPolicyId?: string;
  nowMs?: number;
  // Fresh submission parameters (required when `existingPending` is omitted).
  quote?: CoverQuoteResponse;
  callData?: `0x${string}`;
  prompt?: string;
  title?: string;
  // Resume parameters.
  existingPending?: PendingCoverPayment;
  onPendingChange?: (pending: PendingCoverPayment | null) => void;
}): Promise<SmartWalletCoverPaymentResult> {
  const nowMs = params.nowMs ?? Date.now();
  let activeClient = params.client;
  const account = await activeClient.requestAccount({
    creationHint: { accountType: "sma-b" }
  });
  if (account.address.toLowerCase() !== params.walletAddress.toLowerCase()) {
    throw new Error(
      `Quoted wallet ${params.walletAddress} is not connected. Reconnect or switch to your signed-in wallet before paying CRTVAI.`
    );
  }

  let currentPending: PendingCoverPayment;

  if (params.existingPending?.callsId) {
    if (params.existingPending.walletAddress.toLowerCase() !== params.walletAddress.toLowerCase()) {
      throw new Error("Pending payment wallet does not match the connected wallet.");
    }
    currentPending = params.existingPending;
  } else {
    if (!params.quote || !params.callData) {
      throw new Error("Payment quote is required to initiate a cover transfer.");
    }
    assertNoUnresolvedPendingPayment(params.storage, params.quote.walletAddress);
    if (params.quote.walletAddress.toLowerCase() !== params.walletAddress.toLowerCase()) {
      throw new Error(
        `Quoted wallet ${params.quote.walletAddress} is not connected. Reconnect or switch to your signed-in wallet before paying CRTVAI.`
      );
    }
    if (nowMs >= params.quote.expiresAtSec * 1000) {
      throw new Error("Price quote expired before payment. Request a fresh quote.");
    }

    const initiatingPending: PendingCoverPayment = {
      stage: "initiating",
      quoteId: params.quote.quoteId,
      chainId: params.quote.chainId,
      walletAddress: params.quote.walletAddress,
      amountWei: params.quote.amountWei,
      prompt: (params.prompt ?? "").trim(),
      title: (params.title ?? "").trim(),
      createdAtMs: nowMs,
      expiresAtSec: params.quote.expiresAtSec
    };

    // Must persist & verify BEFORE calling sendCalls.
    writeVerifiedPendingCoverPayment(params.storage, initiatingPending);
    params.onPendingChange?.(initiatingPending);

    let callResult: { id: `0x${string}` };
    try {
      callResult = await activeClient.sendCalls({
        account: params.quote.walletAddress,
        calls: [{ to: params.quote.tokenAddress, data: params.callData }],
        ...(params.paymasterPolicyId
          ? { capabilities: { paymaster: { policyId: params.paymasterPolicyId } } }
          : {})
      });
    } catch (error) {
      if (
        params.paymasterPolicyId &&
        params.createFallbackClient &&
        isPaymasterSponsorshipPrepareError(error)
      ) {
        activeClient = await params.createFallbackClient();
        const fallbackAccount = await activeClient.requestAccount({
          creationHint: { accountType: "sma-b" }
        });
        if (fallbackAccount.address.toLowerCase() !== params.quote.walletAddress.toLowerCase()) {
          throw new Error(
            `Quoted wallet ${params.quote.walletAddress} is not connected. Reconnect or switch to your signed-in wallet before paying CRTVAI.`
          );
        }
        try {
          callResult = await activeClient.sendCalls({
            account: params.quote.walletAddress,
            calls: [{ to: params.quote.tokenAddress, data: params.callData }]
          });
        } catch (fallbackError) {
          if (isUserRejectedError(fallbackError)) {
            clearPendingCoverPayment(params.storage, params.quote.walletAddress);
            params.onPendingChange?.(null);
          }
          throw fallbackError;
        }
      } else {
        if (isUserRejectedError(error)) {
          clearPendingCoverPayment(params.storage, params.quote.walletAddress);
          params.onPendingChange?.(null);
        }
        throw error;
      }
    }

    if (!callResult?.id || !CALLS_ID_RE.test(callResult.id)) {
      throw new Error(
        "Wallet did not return a user-operation ID. Do not pay again until you verify your balance."
      );
    }

    currentPending = {
      ...initiatingPending,
      stage: "calls_submitted",
      callsId: callResult.id
    };

    // Persist callsId immediately BEFORE waiting for receipt hash (PlaylistCheckout pattern).
    writeVerifiedPendingCoverPayment(params.storage, currentPending);
    params.onPendingChange?.(currentPending);
  }

  let status: { status: string; receipts?: Array<{ transactionHash?: string }> };
  try {
    status = await activeClient.waitForCallsStatus({ id: currentPending.callsId! });
  } catch {
    return {
      outcome: "calls_pending",
      pending: currentPending,
      message: "Confirmation pending. Do not pay again — click Check pending payment shortly."
    };
  }

  if (status.status === "failure" || status.status === "reverted") {
    clearPendingCoverPayment(params.storage, currentPending.walletAddress);
    params.onPendingChange?.(null);
    return {
      outcome: "failed",
      message: "Smart wallet transfer failed on-chain. Check your CRTVAI balance before retrying."
    };
  }

  const rawHash = status.receipts?.[0]?.transactionHash;
  if (status.status !== "success" || !rawHash || !TX_HASH_RE.test(rawHash)) {
    return {
      outcome: "calls_pending",
      pending: currentPending,
      message: "Confirmation pending. Do not pay again — click Check pending payment shortly."
    };
  }

  const txHash = rawHash as `0x${string}`;
  const upgraded: PendingCoverPayment = {
    ...currentPending,
    stage: "tx_submitted",
    txHash
  };
  writeVerifiedPendingCoverPayment(params.storage, upgraded);
  params.onPendingChange?.(upgraded);
  return { outcome: "tx_ready", pending: upgraded, txHash };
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

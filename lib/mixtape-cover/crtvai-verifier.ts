import {
  createPublicClient,
  erc20Abi,
  fallback,
  getAddress,
  http,
  parseAbiItem,
  parseEventLogs,
  type Address,
  type Hex,
  type TransactionReceipt
} from "viem";
import {
  curveAbi,
  diamond,
  token as CANONICAL_CRTVAI_MAINNET_TOKEN,
  usdc,
  vault
} from "../crtvai";
import { METOKENS_ABI } from "../metokens";
import { BASE_MAINNET_CHAIN_ID, type ResolvedCoverChainConfig } from "./config";

export const MAX_QUOTE_BLOCK_STALENESS_SEC = 45;
export const RECONCILE_UNSUBMITTED_SETTLE_BUFFER_SEC = 60;
export const RECONCILE_LOG_CHUNK_BLOCKS = BigInt(2_000);
export const RECONCILE_MAX_SCAN_BLOCKS = BigInt(20_000);
export const FINAL_UNPAID_RELEASE_REASON = "reconciled_window_closed_unpaid" as const;

const ERC20_TRANSFER_EVENT = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)"
);

export type VerifiableCoverQuote = {
  quote_id: string;
  wallet_address: string;
  chain_id: number;
  token_address: string;
  treasury_address: string;
  action: "generate";
  amount_wei: string;
  start_block: number;
  created_at_sec: number;
  expires_at_sec: number;
  submitted_tx_hash: string | null;
  submitted_at_sec: number | null;
};

export type CoverTransferVerificationResult =
  | {
      ok: true;
      txHash: Hex;
      logIndex: number;
      blockNumber: number;
      blockTimestampSec: number;
    }
  | {
      ok: false;
      code:
        | "INVALID_PAYMENT_CONFIG"
        | "PAYMENT_TX_FAILED"
        | "PAYMENT_UNCONFIRMED"
        | "BLOCK_HASH_MISMATCH"
        | "TX_PREDATES_QUOTE"
        | "PAYMENT_EXPIRED"
        | "TRANSFER_NOT_FOUND";
      message: string;
    };

export function findMatchingCoverTransferLog(params: {
  quote: VerifiableCoverQuote;
  txHash: Hex;
  receipt: Pick<TransactionReceipt, "logs" | "status" | "blockNumber" | "blockHash">;
  blockHash: Hex;
  blockTimestampSec: number;
  confirmations: number;
  minConfirmations: number;
  confirmationGraceSec: number;
  submittedConfirmationGraceSec: number;
}): CoverTransferVerificationResult {
  const {
    quote,
    txHash,
    receipt,
    blockHash,
    blockTimestampSec,
    confirmations,
    minConfirmations,
    confirmationGraceSec,
    submittedConfirmationGraceSec
  } = params;

  if (quote.wallet_address.toLowerCase() === quote.treasury_address.toLowerCase()) {
    return {
      ok: false,
      code: "INVALID_PAYMENT_CONFIG",
      message: "Payer wallet cannot equal the treasury address."
    };
  }

  if (receipt.status !== "success") {
    return {
      ok: false,
      code: "PAYMENT_TX_FAILED",
      message: "The CRTVAI transfer transaction reverted on-chain."
    };
  }

  if (confirmations < minConfirmations) {
    return {
      ok: false,
      code: "PAYMENT_UNCONFIRMED",
      message: `Waiting for confirmations (${confirmations}/${minConfirmations}).`
    };
  }

  if (blockHash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    return {
      ok: false,
      code: "BLOCK_HASH_MISMATCH",
      message: "Block hash mismatch detected while verifying payment receipt."
    };
  }

  // Reject old transfers mined before this quote existed.
  if (
    receipt.blockNumber <= BigInt(quote.start_block) ||
    blockTimestampSec < quote.created_at_sec
  ) {
    return {
      ok: false,
      code: "TX_PREDATES_QUOTE",
      message: "That transfer predates this payment quote and cannot be used."
    };
  }

  // Allow late confirmation for transfers sent before quote expiry.
  const registeredBeforeExpiry =
    Boolean(quote.submitted_tx_hash) &&
    quote.submitted_tx_hash!.toLowerCase() === txHash.toLowerCase() &&
    quote.submitted_at_sec !== null &&
    quote.submitted_at_sec <= quote.expires_at_sec;

  const maxAllowedTimestampSec =
    quote.expires_at_sec +
    (registeredBeforeExpiry ? submittedConfirmationGraceSec : confirmationGraceSec);

  if (blockTimestampSec > maxAllowedTimestampSec) {
    return {
      ok: false,
      code: "PAYMENT_EXPIRED",
      message: "That transfer confirmed outside the quote recovery window."
    };
  }

  const expectedAmount = BigInt(quote.amount_wei);
  const matching = parseEventLogs({
    abi: erc20Abi,
    eventName: "Transfer",
    logs: receipt.logs
  }).find(
    (log) =>
      log.address.toLowerCase() === quote.token_address.toLowerCase() &&
      log.args.from.toLowerCase() === quote.wallet_address.toLowerCase() &&
      log.args.to.toLowerCase() === quote.treasury_address.toLowerCase() &&
      log.args.value === expectedAmount
  );

  if (!matching || matching.logIndex == null) {
    return {
      ok: false,
      code: "TRANSFER_NOT_FOUND",
      message: "No matching exact CRTVAI transfer to the treasury was found in that transaction."
    };
  }

  return {
    ok: true,
    txHash: txHash.toLowerCase() as Hex,
    logIndex: Number(matching.logIndex),
    blockNumber: Number(receipt.blockNumber),
    blockTimestampSec
  };
}

export function createCoverPublicClient(config: ResolvedCoverChainConfig) {
  return createPublicClient({
    chain: config.chain,
    transport: fallback(
      config.rpcUrls.map((url) =>
        http(url, {
          retryCount: 0,
          timeout: 6000,
          fetchOptions: { cache: "no-store" }
        })
      ),
      { retryCount: 1 }
    )
  });
}

export type MinimalQuoteRpcClient = {
  getChainId: () => Promise<number>;
  getBlock: () => Promise<{ number: bigint; timestamp: bigint }>;
  readContract: (args: {
    address: Address;
    abi: typeof erc20Abi;
    functionName: "balanceOf";
    args: readonly [Address];
  }) => Promise<bigint>;
  multicall: <T extends readonly unknown[]>(args: {
    allowFailure: false;
    contracts: readonly unknown[];
  }) => Promise<T>;
};

function validateHubAndCurveQuote(
  amountWei: bigint,
  hub: { active: boolean; vault: string; asset: string }
): bigint {
  if (
    !hub.active ||
    hub.vault.toLowerCase() !== vault.toLowerCase() ||
    hub.asset.toLowerCase() !== usdc.toLowerCase()
  ) {
    throw Object.assign(new Error("CRTVAI bonding-curve hub mismatch."), {
      status: 503,
      code: "HUB_MISMATCH"
    });
  }
  if (amountWei <= BigInt(0)) {
    throw Object.assign(new Error("Invalid CRTVAI bonding-curve quote."), {
      status: 503,
      code: "INVALID_CURVE_QUOTE"
    });
  }
  return amountWei;
}

export async function fetchLiveDynamicCoverPriceWei(
  config: ResolvedCoverChainConfig,
  clientOverride?: MinimalQuoteRpcClient
): Promise<bigint | null> {
  if (
    config.pricingMode !== "dynamic_usdc" ||
    config.chainId !== BASE_MAINNET_CHAIN_ID ||
    !config.priceUsdcMicros
  ) {
    return config.generatePriceWei;
  }

  const client =
    clientOverride ?? (createCoverPublicClient(config) as unknown as MinimalQuoteRpcClient);
  const rpcChainId = await client.getChainId();
  if (rpcChainId !== BASE_MAINNET_CHAIN_ID) {
    throw Object.assign(
      new Error(`RPC chain mismatch: expected ${BASE_MAINNET_CHAIN_ID}, got ${rpcChainId}.`),
      { status: 503, code: "RPC_CHAIN_MISMATCH" }
    );
  }

  const [amountWei, hub] = await client.multicall<
    [bigint, { active: boolean; vault: string; asset: string }]
  >({
    allowFailure: false,
    contracts: [
      {
        address: diamond,
        abi: curveAbi,
        functionName: "calculateMeTokensMinted",
        args: [CANONICAL_CRTVAI_MAINNET_TOKEN, BigInt(config.priceUsdcMicros)]
      },
      {
        address: diamond,
        abi: METOKENS_ABI,
        functionName: "getHubInfo",
        args: [BigInt(2)]
      }
    ]
  });

  return validateHubAndCurveQuote(amountWei, hub);
}

export async function fetchCoverQuoteChainState(
  config: ResolvedCoverChainConfig,
  walletAddress: Address,
  options?: { clientOverride?: MinimalQuoteRpcClient; nowSec?: number }
): Promise<{ blockNumber: number; blockTimestampSec: number; balanceWei: bigint; amountWei: bigint }> {
  const client =
    options?.clientOverride ??
    (createCoverPublicClient(config) as unknown as MinimalQuoteRpcClient);
  const rpcChainId = await client.getChainId();
  if (rpcChainId !== config.chainId) {
    throw Object.assign(
      new Error(`RPC chain mismatch: expected ${config.chainId}, got ${rpcChainId}.`),
      { status: 503, code: "RPC_CHAIN_MISMATCH" }
    );
  }

  if (config.pricingMode === "dynamic_usdc") {
    if (config.chainId !== BASE_MAINNET_CHAIN_ID || config.priceUsdcMicros == null) {
      throw Object.assign(new Error("Invalid dynamic pricing configuration."), {
        status: 500,
        code: "INVALID_PAYMENT_CONFIG"
      });
    }
    const block = await client.getBlock();
    const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - Number(block.timestamp)) > MAX_QUOTE_BLOCK_STALENESS_SEC) {
      throw Object.assign(new Error("Base RPC returned a stale block while quoting CRTVAI."), {
        status: 503,
        code: "STALE_RPC"
      });
    }

    const [amountWei, balanceWei, hub] = await client.multicall<
      [bigint, bigint, { active: boolean; vault: string; asset: string }]
    >({
      allowFailure: false,
      contracts: [
        {
          address: diamond,
          abi: curveAbi,
          functionName: "calculateMeTokensMinted",
          args: [CANONICAL_CRTVAI_MAINNET_TOKEN, BigInt(config.priceUsdcMicros)]
        },
        {
          address: getAddress(config.tokenAddress),
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [getAddress(walletAddress)]
        },
        {
          address: diamond,
          abi: METOKENS_ABI,
          functionName: "getHubInfo",
          args: [BigInt(2)]
        }
      ]
    });

    return {
      blockNumber: Number(block.number),
      blockTimestampSec: Number(block.timestamp),
      balanceWei,
      amountWei: validateHubAndCurveQuote(amountWei, hub)
    };
  }

  if (config.generatePriceWei == null || config.generatePriceWei <= BigInt(0)) {
    throw Object.assign(new Error("Cover price is not configured."), {
      status: 503,
      code: "MAINNET_CONFIG_INCOMPLETE"
    });
  }

  const [block, balanceWei] = await Promise.all([
    client.getBlock(),
    client.readContract({
      address: getAddress(config.tokenAddress),
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [getAddress(walletAddress)]
    })
  ]);
  return {
    blockNumber: Number(block.number),
    blockTimestampSec: Number(block.timestamp),
    balanceWei,
    amountWei: config.generatePriceWei
  };
}

export type MinimalVerificationRpcClient = {
  getChainId: () => Promise<number>;
  getBlockNumber: () => Promise<bigint>;
  getBlock: (args: { blockNumber: bigint }) => Promise<{ hash: Hex; timestamp: bigint }>;
  getTransactionReceipt: (args: { hash: Hex }) => Promise<TransactionReceipt>;
};

export type MinimalReconciliationRpcClient = {
  getChainId: () => Promise<number>;
  getBlock: (args?: {
    blockNumber?: bigint;
  }) => Promise<{ number: bigint; hash: Hex; timestamp: bigint }>;
  getTransactionReceipt: (args: { hash: Hex }) => Promise<TransactionReceipt>;
  getLogs: (args: {
    address: Address;
    event: unknown;
    args: { from: Address; to: Address };
    fromBlock: bigint;
    toBlock: bigint;
  }) => Promise<
    Array<{
      address: Address;
      transactionHash: Hex | null;
      logIndex: number | null;
      blockNumber: bigint | null;
      args?: { from?: Address; to?: Address; value?: bigint };
    }>
  >;
};

export type CoverQuoteReconciliationResult =
  | {
      outcome: "payment_found";
      txHash: Hex;
      logIndex: number;
      blockNumber: number;
      blockTimestampSec: number;
    }
  | {
      outcome: "unpaid_verified";
      reason: typeof FINAL_UNPAID_RELEASE_REASON | "reconciled_tx_reverted";
      scannedToBlock: number;
    }
  | { outcome: "still_pending"; reason: string }
  | { outcome: "inconclusive"; reason: string };

export function resolveQuoteMaxAllowedTimestampSec(
  quote: VerifiableCoverQuote,
  config: Pick<ResolvedCoverChainConfig, "confirmationGraceSec" | "submittedConfirmationGraceSec">
): number {
  const registeredBeforeExpiry =
    Boolean(quote.submitted_tx_hash) &&
    quote.submitted_at_sec !== null &&
    quote.submitted_at_sec <= quote.expires_at_sec;

  return (
    quote.expires_at_sec +
    (registeredBeforeExpiry
      ? config.submittedConfirmationGraceSec
      : config.confirmationGraceSec)
  );
}

/**
 * Binary-searches the inclusive last block whose timestamp is <= `maxAllowedTimestampSec`.
 * Bounds log reconciliation to the quote's actual payment window instead of `latestBlock`,
 * so arbitrarily old abandoned quotes remain reconcilable in O(log N) RPC calls.
 */
async function findQuoteWindowEndBlock(params: {
  client: MinimalReconciliationRpcClient;
  quote: VerifiableCoverQuote;
  maxAllowedTimestampSec: number;
  latestBlock: { number: bigint; hash: Hex; timestamp: bigint };
}): Promise<{ windowClosed: boolean; scanEndBlock: bigint | null }> {
  const fromBlock = BigInt(params.quote.start_block) + BigInt(1);
  if (params.latestBlock.number < fromBlock) {
    return { windowClosed: false, scanEndBlock: null };
  }
  if (Number(params.latestBlock.timestamp) <= params.maxAllowedTimestampSec) {
    return { windowClosed: false, scanEndBlock: params.latestBlock.number };
  }

  const firstBlock = await params.client.getBlock({ blockNumber: fromBlock });
  if (Number(firstBlock.timestamp) > params.maxAllowedTimestampSec) {
    return { windowClosed: true, scanEndBlock: null };
  }

  let lo = fromBlock;
  let hi = params.latestBlock.number;

  // One fast upper-bound probe near the quote window length avoids scanning wide spans on Base (~2s/block).
  const windowSec = Math.max(64, params.maxAllowedTimestampSec - params.quote.created_at_sec);
  const probe = lo + BigInt(windowSec);
  if (probe > lo && probe < hi) {
    const probeBlock = await params.client.getBlock({ blockNumber: probe });
    if (Number(probeBlock.timestamp) > params.maxAllowedTimestampSec) {
      hi = probe;
    } else {
      lo = probe;
    }
  }

  while (lo + BigInt(1) < hi) {
    const mid = lo + (hi - lo) / BigInt(2);
    const midBlock = await params.client.getBlock({ blockNumber: mid });
    if (Number(midBlock.timestamp) <= params.maxAllowedTimestampSec) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  return { windowClosed: true, scanEndBlock: lo };
}

export async function fetchCoverWalletBalance(
  config: ResolvedCoverChainConfig,
  walletAddress: Address
): Promise<bigint> {
  const client = createCoverPublicClient(config);
  return client.readContract({
    address: getAddress(config.tokenAddress),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [getAddress(walletAddress)]
  });
}

/**
 * Checks on-chain state strictly bounded to the quote's payment window before releasing
 * an expired quote reservation.
 * - Never releases a quote while a valid late payment can still arrive during its grace window.
 * - Bounds log scans via binary search to the quote's payment window (not `latestBlock`),
 *   so old abandoned quotes past 20,000 blocks still reconcile cleanly instead of stalling forever.
 * - Fails closed (`inconclusive` / `still_pending`) on any RPC uncertainty.
 */
export async function reconcileExpiredCoverQuoteOnChain(params: {
  config: ResolvedCoverChainConfig;
  quote: VerifiableCoverQuote;
  isReceiptAlreadyClaimed?: (txHash: Hex, logIndex: number) => Promise<boolean>;
  clientOverride?: MinimalReconciliationRpcClient;
  settleBufferSec?: number;
}): Promise<CoverQuoteReconciliationResult> {
  const { config, quote } = params;
  const client =
    params.clientOverride ??
    (createCoverPublicClient(config) as unknown as MinimalReconciliationRpcClient);

  try {
    const rpcChainId = await client.getChainId();
    if (rpcChainId !== config.chainId) {
      return {
        outcome: "inconclusive",
        reason: `RPC chain mismatch: expected ${config.chainId}, got ${rpcChainId}.`
      };
    }

    const latestBlock = await client.getBlock();
    const maxAllowedTimestampSec = resolveQuoteMaxAllowedTimestampSec(quote, config);
    let submittedTxReverted = false;

    if (quote.submitted_tx_hash) {
      const normalizedSubmitted = quote.submitted_tx_hash.toLowerCase() as Hex;
      let receipt: TransactionReceipt | null = null;
      try {
        receipt = await client.getTransactionReceipt({ hash: normalizedSubmitted });
      } catch (error) {
        const message = error instanceof Error ? error.message.toLowerCase() : "";
        const isNotFound =
          message.includes("not be found") ||
          message.includes("not found") ||
          (error as { name?: string })?.name === "TransactionReceiptNotFoundError";
        if (!isNotFound) {
          return {
            outcome: "inconclusive",
            reason: "Failed to fetch submitted transaction receipt from RPC."
          };
        }
      }

      if (receipt) {
        const confirmations =
          latestBlock.number >= receipt.blockNumber
            ? Number(latestBlock.number - receipt.blockNumber + BigInt(1))
            : 0;
        if (receipt.status === "success") {
          const receiptBlock = await client.getBlock({ blockNumber: receipt.blockNumber });
          const check = findMatchingCoverTransferLog({
            quote,
            txHash: normalizedSubmitted,
            receipt,
            blockHash: receiptBlock.hash,
            blockTimestampSec: Number(receiptBlock.timestamp),
            confirmations,
            minConfirmations: config.minConfirmations,
            confirmationGraceSec: config.confirmationGraceSec,
            submittedConfirmationGraceSec: config.submittedConfirmationGraceSec
          });
          if (check.ok) {
            const alreadyClaimed = params.isReceiptAlreadyClaimed
              ? await params.isReceiptAlreadyClaimed(check.txHash, check.logIndex)
              : false;
            if (!alreadyClaimed) {
              return {
                outcome: "payment_found",
                txHash: check.txHash,
                logIndex: check.logIndex,
                blockNumber: check.blockNumber,
                blockTimestampSec: check.blockTimestampSec
              };
            }
          } else if (check.code === "PAYMENT_UNCONFIRMED") {
            return {
              outcome: "still_pending",
              reason: check.message
            };
          }
        } else if (receipt.status === "reverted" && confirmations >= config.minConfirmations) {
          submittedTxReverted = true;
        }
      }
    }

    const fromBlock = BigInt(quote.start_block) + BigInt(1);
    const { windowClosed, scanEndBlock } = await findQuoteWindowEndBlock({
      client,
      quote,
      maxAllowedTimestampSec,
      latestBlock
    });

    if (scanEndBlock !== null) {
      if (scanEndBlock - fromBlock > RECONCILE_MAX_SCAN_BLOCKS) {
        return {
          outcome: "inconclusive",
          reason: "Quote payment window block span exceeds safe RPC reconciliation limit."
        };
      }

      const expectedAmount = BigInt(quote.amount_wei);
      const tokenAddress = getAddress(quote.token_address);
      const fromAddress = getAddress(quote.wallet_address);
      const toAddress = getAddress(quote.treasury_address);

      for (let cursor = fromBlock; cursor <= scanEndBlock; cursor += RECONCILE_LOG_CHUNK_BLOCKS) {
        const chunkEnd =
          cursor + RECONCILE_LOG_CHUNK_BLOCKS - BigInt(1) <= scanEndBlock
            ? cursor + RECONCILE_LOG_CHUNK_BLOCKS - BigInt(1)
            : scanEndBlock;
        const logs = await client.getLogs({
          address: tokenAddress,
          event: ERC20_TRANSFER_EVENT,
          args: { from: fromAddress, to: toAddress },
          fromBlock: cursor,
          toBlock: chunkEnd
        });

        for (const log of logs) {
          if (
            log.transactionHash == null ||
            log.logIndex == null ||
            log.blockNumber == null ||
            log.args?.value !== expectedAmount
          ) {
            continue;
          }
          const txHash = log.transactionHash.toLowerCase() as Hex;
          const logIndex = Number(log.logIndex);
          const alreadyClaimed = params.isReceiptAlreadyClaimed
            ? await params.isReceiptAlreadyClaimed(txHash, logIndex)
            : false;
          if (alreadyClaimed) {
            continue;
          }
          const logBlock = await client.getBlock({ blockNumber: log.blockNumber });
          const blockTimestampSec = Number(logBlock.timestamp);
          if (
            blockTimestampSec >= quote.created_at_sec &&
            blockTimestampSec <= maxAllowedTimestampSec
          ) {
            return {
              outcome: "payment_found",
              txHash,
              logIndex,
              blockNumber: Number(log.blockNumber),
              blockTimestampSec
            };
          }
        }
      }
    }

    if (!windowClosed) {
      return {
        outcome: "still_pending",
        reason: "Quote is still within its on-chain payment confirmation window."
      };
    }

    return {
      outcome: "unpaid_verified",
      reason: submittedTxReverted ? "reconciled_tx_reverted" : FINAL_UNPAID_RELEASE_REASON,
      scannedToBlock: Number(scanEndBlock ?? latestBlock.number)
    };
  } catch (error) {
    return {
      outcome: "inconclusive",
      reason:
        error instanceof Error
          ? error.message.slice(0, 180)
          : "RPC error while reconciling expired quote."
    };
  }
}

export async function verifyOnChainCoverPayment(
  config: ResolvedCoverChainConfig,
  quote: VerifiableCoverQuote,
  txHash: Hex,
  clientOverride?: MinimalVerificationRpcClient
): Promise<CoverTransferVerificationResult> {
  const client = clientOverride ?? createCoverPublicClient(config);
  const rpcChainId = await client.getChainId();
  if (rpcChainId !== config.chainId) {
    throw Object.assign(
      new Error(`RPC chain mismatch: expected ${config.chainId}, got ${rpcChainId}.`),
      { status: 503, code: "RPC_CHAIN_MISMATCH" }
    );
  }

  const normalizedHash = txHash.toLowerCase() as Hex;
  const receipt = await client.getTransactionReceipt({ hash: normalizedHash });
  const [latestBlockNumber, block] = await Promise.all([
    client.getBlockNumber(),
    client.getBlock({ blockNumber: receipt.blockNumber })
  ]);

  const confirmations =
    latestBlockNumber >= receipt.blockNumber
      ? Number(latestBlockNumber - receipt.blockNumber + BigInt(1))
      : 0;

  return findMatchingCoverTransferLog({
    quote,
    txHash: normalizedHash,
    receipt,
    blockHash: block.hash,
    blockTimestampSec: Number(block.timestamp),
    confirmations,
    minConfirmations: config.minConfirmations,
    confirmationGraceSec: config.confirmationGraceSec,
    submittedConfirmationGraceSec: config.submittedConfirmationGraceSec
  });
}

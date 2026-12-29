import {
  createPublicClient,
  erc20Abi,
  fallback,
  getAddress,
  http,
  parseEventLogs,
  type Address,
  type Hex,
  type TransactionReceipt
} from "viem";
import type { ResolvedCoverChainConfig } from "./config";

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

export async function fetchCoverQuoteChainState(
  config: ResolvedCoverChainConfig,
  walletAddress: Address
): Promise<{ blockNumber: number; blockTimestampSec: number; balanceWei: bigint }> {
  const client = createCoverPublicClient(config);
  const rpcChainId = await client.getChainId();
  if (rpcChainId !== config.chainId) {
    throw Object.assign(
      new Error(`RPC chain mismatch: expected ${config.chainId}, got ${rpcChainId}.`),
      { status: 503, code: "RPC_CHAIN_MISMATCH" }
    );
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
    balanceWei
  };
}

export type MinimalVerificationRpcClient = {
  getChainId: () => Promise<number>;
  getBlockNumber: () => Promise<bigint>;
  getBlock: (args: { blockNumber: bigint }) => Promise<{ hash: Hex; timestamp: bigint }>;
  getTransactionReceipt: (args: { hash: Hex }) => Promise<TransactionReceipt>;
};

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

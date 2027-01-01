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

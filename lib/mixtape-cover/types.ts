export type CoverAction = "generate";

export type CoverJobStatus =
  | "paid"
  | "running"
  | "succeeded"
  | "failed_retryable"
  | "failed_exhausted";

export type CoverCommitStatus = "none" | "committing" | "committed";

export type CoverPricingMode = "dynamic_usdc" | "fixed_wei";

export type CoverConfigResponse = {
  enabled: boolean;
  reason?: string;
  chainId: number;
  chainName: string;
  mainnetEnabled: boolean;
  tokenAddress: `0x${string}` | null;
  tokenSymbol: string;
  tokenDecimals: number;
  treasuryAddress: `0x${string}` | null;
  pricingMode?: CoverPricingMode;
  priceUsdcMicros?: number | null;
  generatePriceWei: string | null;
  quoteTtlSeconds: number;
  minConfirmations: number;
  pilotMode?: boolean;
  pilotMaxPaidJobs?: number | null;
  pilotPaidJobsUsed?: number;
  pilotRemainingPaidJobs?: number | null;
  pilotMaxGeminiCalls?: number | null;
  pilotGeminiCallsUsed?: number;
};

export type CoverQuoteResponse = {
  quoteId: string;
  walletAddress: `0x${string}`;
  chainId: number;
  tokenAddress: `0x${string}`;
  treasuryAddress: `0x${string}`;
  action: CoverAction;
  pricingMode?: CoverPricingMode;
  priceUsdcMicros?: number | null;
  amountWei: string;
  balanceWei: string;
  startBlock: number;
  createdAtSec: number;
  expiresAtSec: number;
};

export type CoverJobSummary = {
  jobId: string;
  quoteId: string;
  chainId: number;
  action: CoverAction;
  amountWei: string;
  txHash: `0x${string}`;
  status: CoverJobStatus;
  retryCount: number;
  maxRetries: number;
  uncertainTimeoutCount: number;
  maxUncertainTimeouts: number;
  canRetry: boolean;
  commitStatus: CoverCommitStatus;
  previewUrl: string | null;
  groveUri: string | null;
  groveUrl: string | null;
  groveStorageKey: string | null;
  prompt: string;
  title: string;
  lastErrorCode: string | null;
  lastErrorMsg: string | null;
  updatedAt: number;
};

export type CoverCommitResponse = {
  jobId: string;
  groveUri: string;
  groveUrl: string;
  storageKey: string;
  alreadyCommitted: boolean;
};

export type CoverApiErrorPayload = {
  error: string;
  code: string;
  retryable?: boolean;
  job?: CoverJobSummary;
};

export type PendingSubmittedQuote = {
  quoteId: string;
  chainId: number;
  walletAddress: `0x${string}`;
  amountWei: string;
  txHash: `0x${string}`;
  submittedAtSec: number;
  expiresAtSec: number;
  prompt: string;
  title: string;
};

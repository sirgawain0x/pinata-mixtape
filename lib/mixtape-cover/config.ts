import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { base, baseSepolia } from "viem/chains";
import { token as CANONICAL_CRTVAI_MAINNET_TOKEN } from "../crtvai";
import type { CoverConfigResponse, CoverPricingMode } from "./types";

export const BASE_SEPOLIA_CHAIN_ID = baseSepolia.id; // 84532
export const BASE_MAINNET_CHAIN_ID = base.id; // 8453
export const DEFAULT_MAINNET_PRICE_USDC_MICROS = 50_000; // $0.05 USDC (6 decimals)
export const MAX_MAINNET_PRICE_USDC_MICROS = 100_000_000; // $100 USDC safety cap

export const QUOTE_TTL_SEC = 300;
export const CONFIRMATION_GRACE_SEC = 900;
export const SUBMITTED_CONFIRMATION_GRACE_SEC = 3600;
export const LEASE_TTL_MS = 45_000;
export const LEASE_RENEW_INTERVAL_MS = 15_000;
export const COMMIT_LEASE_TTL_MS = 60_000;
export const MAX_RETRIES = 3;
export const MAX_UNCERTAIN_TIMEOUTS = 1;
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_PILOT_MAX_PAID_JOBS = 1;
export const DEFAULT_PILOT_MAX_GEMINI_CALLS = 4;

export class CoverConfigError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "CoverConfigError";
    this.status = status;
    this.code = code;
  }
}

export type ResolvedCoverChainConfig = {
  chainId: number;
  chainName: string;
  chain: typeof baseSepolia | typeof base;
  mainnetEnabled: boolean;
  pilotMode: boolean;
  maxPaidJobs: number | null;
  maxGeminiCalls: number | null;
  tokenAddress: Address;
  tokenSymbol: string;
  tokenDecimals: number;
  treasuryAddress: Address;
  pricingMode: CoverPricingMode;
  priceUsdcMicros: number | null;
  generatePriceWei: bigint | null;
  rpcUrls: string[];
  quoteTtlSeconds: number;
  confirmationGraceSec: number;
  submittedConfirmationGraceSec: number;
  minConfirmations: number;
  leaseTtlMs: number;
  leaseRenewIntervalMs: number;
  commitLeaseTtlMs: number;
  maxRetries: number;
  maxUncertainTimeouts: number;
  geminiTimeoutMs: number;
  draftTtlMs: number;
};

export type ResolvedCoverGroveConfig = {
  environment: "sepolia" | "mainnet";
  chainId: number;
  backendUrl?: string;
  authToken?: string;
};

export type ParsedAllowedWallets = {
  configured: boolean;
  wallets: Set<string>;
};

function parsePositiveWei(raw: string | undefined): bigint | null {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const value = BigInt(trimmed);
  return value > BigInt(0) ? value : null;
}

function parseAddress(raw: string | undefined): Address | null {
  const trimmed = raw?.trim();
  if (!trimmed || !isAddress(trimmed) || trimmed.toLowerCase() === zeroAddress) {
    return null;
  }
  return getAddress(trimmed);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function isCoverEmergencyOffEnv(): boolean {
  const raw = process.env.MIXTAPE_COVER_EMERGENCY_OFF?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

export function isCoverFeatureEnabled(): boolean {
  if (isCoverEmergencyOffEnv()) return false;
  return process.env.MIXTAPE_COVER_ENABLED?.trim().toLowerCase() === "true";
}

export function assertCoverFeatureEnabled(): void {
  if (isCoverEmergencyOffEnv()) {
    throw new CoverConfigError(
      "Mixtape cover generation is temporarily paused.",
      503,
      "COVER_EMERGENCY_STOPPED"
    );
  }
  if (!isCoverFeatureEnabled()) {
    throw new CoverConfigError(
      "Mixtape cover generation is disabled.",
      503,
      "COVER_FEATURE_DISABLED"
    );
  }
}

export function isCoverMainnetEnabled(): boolean {
  return process.env.MIXTAPE_COVER_MAINNET_ENABLED?.trim().toLowerCase() === "true";
}

export function resolveActiveCoverChainId(): number {
  const raw = process.env.MIXTAPE_COVER_CHAIN_ID?.trim();
  if (!raw) return BASE_SEPOLIA_CHAIN_ID;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : BASE_SEPOLIA_CHAIN_ID;
}

export function parseAllowedCoverWallets(): ParsedAllowedWallets {
  const raw = process.env.MIXTAPE_COVER_ALLOWED_WALLETS?.trim() ?? "";
  if (!raw) {
    return { configured: false, wallets: new Set<string>() };
  }
  const entries = raw.split(",");
  const wallets = new Set<string>();
  for (const entry of entries) {
    const candidate = entry.trim();
    if (!candidate || !isAddress(candidate) || candidate.toLowerCase() === zeroAddress) {
      throw new CoverConfigError(
        "Invalid MIXTAPE_COVER_ALLOWED_WALLETS configuration.",
        500,
        "PILOT_CONFIG_INVALID"
      );
    }
    wallets.add(getAddress(candidate).toLowerCase());
  }
  return { configured: wallets.size > 0, wallets };
}

export function isCoverPilotMode(targetChainId: number): boolean {
  const raw = process.env.MIXTAPE_COVER_PILOT_MODE?.trim().toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  if (targetChainId === BASE_MAINNET_CHAIN_ID) {
    // Fail-closed: Base Mainnet defaults to private pilot mode unless explicitly opened.
    return true;
  }
  return Boolean(process.env.MIXTAPE_COVER_ALLOWED_WALLETS?.trim());
}

export function isCoverWalletAllowed(
  walletAddress: string | null | undefined,
  targetChainId: number
): boolean {
  const { configured, wallets } = parseAllowedCoverWallets();
  if (isCoverPilotMode(targetChainId) && !configured) {
    return false;
  }
  if (!configured) {
    return true;
  }
  if (!walletAddress || !isAddress(walletAddress)) {
    return false;
  }
  return wallets.has(getAddress(walletAddress).toLowerCase());
}

export function assertCoverWalletAllowed(walletAddress: string, targetChainId: number): void {
  const { configured, wallets } = parseAllowedCoverWallets();
  if (isCoverPilotMode(targetChainId) && !configured) {
    throw new CoverConfigError(
      "Private cover pilot requires MIXTAPE_COVER_ALLOWED_WALLETS.",
      503,
      "PILOT_CONFIG_INCOMPLETE"
    );
  }
  if (configured) {
    const normalized = isAddress(walletAddress) ? getAddress(walletAddress).toLowerCase() : "";
    if (!normalized || !wallets.has(normalized)) {
      throw new CoverConfigError(
        "Mixtape cover generation is currently limited to invited pilot wallets.",
        403,
        "COVER_PILOT_RESTRICTED"
      );
    }
  }
}

export function resolveMaxPaidJobs(targetChainId: number): number | null {
  const pilotMode = isCoverPilotMode(targetChainId);
  const raw = process.env.MIXTAPE_COVER_MAX_PAID_JOBS?.trim().toLowerCase();
  if (!raw) {
    return pilotMode ? DEFAULT_PILOT_MAX_PAID_JOBS : null;
  }
  if (raw === "unlimited" || raw === "0") {
    if (pilotMode) {
      throw new CoverConfigError(
        "Invalid MIXTAPE_COVER_MAX_PAID_JOBS configuration.",
        500,
        "PILOT_CONFIG_INVALID"
      );
    }
    return null;
  }
  if (!/^\d+$/.test(raw)) {
    throw new CoverConfigError(
      "Invalid MIXTAPE_COVER_MAX_PAID_JOBS configuration.",
      500,
      "PILOT_CONFIG_INVALID"
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CoverConfigError(
      "Invalid MIXTAPE_COVER_MAX_PAID_JOBS configuration.",
      500,
      "PILOT_CONFIG_INVALID"
    );
  }
  return value;
}

export function resolveMaxGeminiCalls(targetChainId: number): number | null {
  const pilotMode = isCoverPilotMode(targetChainId);
  const raw = process.env.MIXTAPE_COVER_MAX_GEMINI_CALLS?.trim().toLowerCase();
  if (!raw) {
    return pilotMode ? DEFAULT_PILOT_MAX_GEMINI_CALLS : null;
  }
  if (raw === "unlimited" || raw === "0") {
    if (pilotMode) {
      throw new CoverConfigError(
        "Invalid MIXTAPE_COVER_MAX_GEMINI_CALLS configuration.",
        500,
        "PILOT_CONFIG_INVALID"
      );
    }
    return null;
  }
  if (!/^\d+$/.test(raw)) {
    throw new CoverConfigError(
      "Invalid MIXTAPE_COVER_MAX_GEMINI_CALLS configuration.",
      500,
      "PILOT_CONFIG_INVALID"
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CoverConfigError(
      "Invalid MIXTAPE_COVER_MAX_GEMINI_CALLS configuration.",
      500,
      "PILOT_CONFIG_INVALID"
    );
  }
  return value;
}

function rpcUrlsForChain(targetChainId: number): string[] {
  const candidates: string[] = [];
  if (targetChainId === BASE_SEPOLIA_CHAIN_ID) {
    const explicit = process.env.MIXTAPE_COVER_SEPOLIA_RPC_URL?.trim();
    const x402Rpc = process.env.MIXTAPE_X402_RPC_URL?.trim();
    const alchemyKey = process.env.ALCHEMY_API_KEY?.trim();
    if (explicit) candidates.push(explicit);
    if (x402Rpc) candidates.push(x402Rpc);
    if (alchemyKey) {
      candidates.push(`https://base-sepolia.g.alchemy.com/v2/${alchemyKey}`);
    }
    candidates.push(baseSepolia.rpcUrls.default.http[0]);
  } else {
    const explicit = process.env.MIXTAPE_COVER_MAINNET_RPC_URL?.trim();
    const alchemyRpc = process.env.ALCHEMY_RPC_URL?.trim();
    const alchemyKey = process.env.ALCHEMY_API_KEY?.trim();
    if (explicit) candidates.push(explicit);
    if (alchemyRpc && !alchemyRpc.includes("sepolia")) candidates.push(alchemyRpc);
    if (alchemyKey) {
      candidates.push(`https://base-mainnet.g.alchemy.com/v2/${alchemyKey}`);
    }
    candidates.push(base.rpcUrls.default.http[0]);
  }
  return [...new Set(candidates.filter(Boolean))];
}

export function assertChainAllowed(targetChainId: number): ResolvedCoverChainConfig {
  assertCoverFeatureEnabled();
  const mainnetEnabled = isCoverMainnetEnabled();
  const minConfirmations = parsePositiveInt(process.env.MIXTAPE_COVER_MIN_CONFIRMATIONS, 1);
  const geminiTimeoutMs = parsePositiveInt(process.env.GEMINI_COVER_TIMEOUT_MS, 60_000);
  const tokenDecimals = parsePositiveInt(process.env.MIXTAPE_COVER_CRTVAI_DECIMALS, 18);

  if (targetChainId === BASE_MAINNET_CHAIN_ID) {
    if (!mainnetEnabled) {
      throw new CoverConfigError(
        "Base Mainnet cover payments are disabled until verified token and pricing are configured.",
        403,
        "MAINNET_DISABLED"
      );
    }
    const tokenAddress = parseAddress(process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TOKEN);
    const treasuryAddress = parseAddress(
      process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TREASURY || process.env.MIXTAPE_CRTVAI_TREASURY
    );
    if (!tokenAddress || !treasuryAddress) {
      throw new CoverConfigError(
        "Base Mainnet cover payment config is incomplete.",
        503,
        "MAINNET_CONFIG_INCOMPLETE"
      );
    }
    const rawUsdcMicros = process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_USDC_MICROS?.trim();
    const rawStaticWei = process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_WEI?.trim();
    let pricingMode: CoverPricingMode;
    let priceUsdcMicros: number | null = null;
    let generatePriceWei: bigint | null = null;

    if (rawUsdcMicros) {
      const parsedUsdcMicros = Number(rawUsdcMicros);
      if (
        !/^\d+$/.test(rawUsdcMicros) ||
        !Number.isSafeInteger(parsedUsdcMicros) ||
        parsedUsdcMicros <= 0 ||
        parsedUsdcMicros > MAX_MAINNET_PRICE_USDC_MICROS
      ) {
        throw new CoverConfigError(
          "Invalid MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_USDC_MICROS configuration.",
          500,
          "INVALID_PAYMENT_CONFIG"
        );
      }
      pricingMode = "dynamic_usdc";
      priceUsdcMicros = parsedUsdcMicros;
    } else if (rawStaticWei) {
      generatePriceWei = parsePositiveWei(rawStaticWei);
      if (!generatePriceWei) {
        throw new CoverConfigError(
          "Base Mainnet cover payment config is incomplete.",
          503,
          "MAINNET_CONFIG_INCOMPLETE"
        );
      }
      pricingMode = "fixed_wei";
    } else {
      pricingMode = "dynamic_usdc";
      priceUsdcMicros = DEFAULT_MAINNET_PRICE_USDC_MICROS;
    }
    if (tokenAddress.toLowerCase() !== CANONICAL_CRTVAI_MAINNET_TOKEN.toLowerCase()) {
      throw new CoverConfigError(
        "Base Mainnet cover token must match the canonical CRTVAI token contract.",
        500,
        "INVALID_PAYMENT_CONFIG"
      );
    }
    if (tokenAddress.toLowerCase() === treasuryAddress.toLowerCase()) {
      throw new CoverConfigError("Invalid payment configuration.", 500, "INVALID_PAYMENT_CONFIG");
    }
    const pilotMode = isCoverPilotMode(BASE_MAINNET_CHAIN_ID);
    const allowlist = parseAllowedCoverWallets();
    if (pilotMode && !allowlist.configured) {
      throw new CoverConfigError(
        "Private cover pilot requires MIXTAPE_COVER_ALLOWED_WALLETS.",
        503,
        "PILOT_CONFIG_INCOMPLETE"
      );
    }
    const maxPaidJobs = resolveMaxPaidJobs(BASE_MAINNET_CHAIN_ID);
    const maxGeminiCalls = resolveMaxGeminiCalls(BASE_MAINNET_CHAIN_ID);
    // Validate storage isolation eagerly when mainnet is enabled.
    resolveCoverGroveConfig(BASE_MAINNET_CHAIN_ID);
    return {
      chainId: BASE_MAINNET_CHAIN_ID,
      chainName: "Base",
      chain: base,
      mainnetEnabled: true,
      pilotMode,
      maxPaidJobs,
      maxGeminiCalls,
      tokenAddress,
      tokenSymbol: "CRTVAI",
      tokenDecimals,
      treasuryAddress,
      pricingMode,
      priceUsdcMicros,
      generatePriceWei,
      rpcUrls: rpcUrlsForChain(BASE_MAINNET_CHAIN_ID),
      quoteTtlSeconds: QUOTE_TTL_SEC,
      confirmationGraceSec: CONFIRMATION_GRACE_SEC,
      submittedConfirmationGraceSec: SUBMITTED_CONFIRMATION_GRACE_SEC,
      minConfirmations,
      leaseTtlMs: LEASE_TTL_MS,
      leaseRenewIntervalMs: LEASE_RENEW_INTERVAL_MS,
      commitLeaseTtlMs: COMMIT_LEASE_TTL_MS,
      maxRetries: MAX_RETRIES,
      maxUncertainTimeouts: MAX_UNCERTAIN_TIMEOUTS,
      geminiTimeoutMs,
      draftTtlMs: DRAFT_TTL_MS
    };
  }

  if (targetChainId === BASE_SEPOLIA_CHAIN_ID) {
    const tokenAddress = parseAddress(process.env.MIXTAPE_COVER_CRTVAI_SEPOLIA_TOKEN);
    const treasuryAddress = parseAddress(process.env.MIXTAPE_COVER_CRTVAI_SEPOLIA_TREASURY);
    const generatePriceWei = parsePositiveWei(process.env.MIXTAPE_COVER_CRTVAI_SEPOLIA_PRICE_WEI);
    if (!tokenAddress || !treasuryAddress || !generatePriceWei) {
      throw new CoverConfigError(
        "Base Sepolia CRTVAI cover payments are not configured yet.",
        503,
        "SEPOLIA_CONFIG_INCOMPLETE"
      );
    }
    if (tokenAddress.toLowerCase() === treasuryAddress.toLowerCase()) {
      throw new CoverConfigError("Invalid payment configuration.", 500, "INVALID_PAYMENT_CONFIG");
    }
    const pilotMode = isCoverPilotMode(BASE_SEPOLIA_CHAIN_ID);
    const allowlist = parseAllowedCoverWallets();
    if (pilotMode && !allowlist.configured) {
      throw new CoverConfigError(
        "Private cover pilot requires MIXTAPE_COVER_ALLOWED_WALLETS.",
        503,
        "PILOT_CONFIG_INCOMPLETE"
      );
    }
    const maxPaidJobs = resolveMaxPaidJobs(BASE_SEPOLIA_CHAIN_ID);
    const maxGeminiCalls = resolveMaxGeminiCalls(BASE_SEPOLIA_CHAIN_ID);
    resolveCoverGroveConfig(BASE_SEPOLIA_CHAIN_ID);
    return {
      chainId: BASE_SEPOLIA_CHAIN_ID,
      chainName: "Base Sepolia",
      chain: baseSepolia,
      mainnetEnabled,
      pilotMode,
      maxPaidJobs,
      maxGeminiCalls,
      tokenAddress,
      tokenSymbol: "CRTVAI",
      tokenDecimals,
      treasuryAddress,
      pricingMode: "fixed_wei",
      priceUsdcMicros: null,
      generatePriceWei,
      rpcUrls: rpcUrlsForChain(BASE_SEPOLIA_CHAIN_ID),
      quoteTtlSeconds: QUOTE_TTL_SEC,
      confirmationGraceSec: CONFIRMATION_GRACE_SEC,
      submittedConfirmationGraceSec: SUBMITTED_CONFIRMATION_GRACE_SEC,
      minConfirmations,
      leaseTtlMs: LEASE_TTL_MS,
      leaseRenewIntervalMs: LEASE_RENEW_INTERVAL_MS,
      commitLeaseTtlMs: COMMIT_LEASE_TTL_MS,
      maxRetries: MAX_RETRIES,
      maxUncertainTimeouts: MAX_UNCERTAIN_TIMEOUTS,
      geminiTimeoutMs,
      draftTtlMs: DRAFT_TTL_MS
    };
  }

  throw new CoverConfigError(
    `Unsupported chainId ${targetChainId}. Only Base Sepolia (84532) is enabled.`,
    400,
    "UNSUPPORTED_CHAIN"
  );
}

/**
 * Keeps Base Sepolia test storage credentials strictly separated from production Grove credentials.
 */
export function resolveCoverGroveConfig(targetChainId: number): ResolvedCoverGroveConfig {
  const sepoliaUrl = process.env.MIXTAPE_COVER_SEPOLIA_GROVE_API_URL?.trim() || "";
  const sepoliaToken = process.env.MIXTAPE_COVER_SEPOLIA_GROVE_AUTH_TOKEN?.trim() || "";
  const sepoliaGroveChainId = parsePositiveInt(
    process.env.MIXTAPE_COVER_SEPOLIA_GROVE_CHAIN_ID,
    BASE_SEPOLIA_CHAIN_ID
  );

  const mainnetUrl = process.env.MIXTAPE_COVER_MAINNET_GROVE_API_URL?.trim() || "";
  const mainnetToken = process.env.MIXTAPE_COVER_MAINNET_GROVE_AUTH_TOKEN?.trim() || "";
  const mainnetGroveChainId = parsePositiveInt(
    process.env.MIXTAPE_COVER_MAINNET_GROVE_CHAIN_ID,
    BASE_MAINNET_CHAIN_ID
  );

  if (sepoliaToken && mainnetToken && sepoliaToken === mainnetToken) {
    throw new CoverConfigError(
      "Sepolia and Mainnet Grove storage auth tokens must be separate.",
      500,
      "STORAGE_CONFIG_ISOLATION_ERROR"
    );
  }
  if (sepoliaUrl && mainnetUrl && sepoliaUrl.replace(/\/+$/, "") === mainnetUrl.replace(/\/+$/, "")) {
    throw new CoverConfigError(
      "Sepolia and Mainnet Grove API URLs must be separate.",
      500,
      "STORAGE_CONFIG_ISOLATION_ERROR"
    );
  }

  if (targetChainId === BASE_SEPOLIA_CHAIN_ID) {
    if (sepoliaGroveChainId === BASE_MAINNET_CHAIN_ID) {
      throw new CoverConfigError(
        "Sepolia cover storage cannot target Base Mainnet (8453) Grove ACLs.",
        500,
        "STORAGE_CONFIG_ISOLATION_ERROR"
      );
    }
    return {
      environment: "sepolia",
      chainId: sepoliaGroveChainId,
      ...(sepoliaUrl ? { backendUrl: sepoliaUrl } : {}),
      ...(sepoliaToken ? { authToken: sepoliaToken } : {})
    };
  }

  if (targetChainId === BASE_MAINNET_CHAIN_ID) {
    if (!isCoverMainnetEnabled()) {
      throw new CoverConfigError(
        "Base Mainnet Grove storage is disabled while mainnet payments are disabled.",
        403,
        "MAINNET_DISABLED"
      );
    }
    return {
      environment: "mainnet",
      chainId: mainnetGroveChainId,
      ...(mainnetUrl ? { backendUrl: mainnetUrl } : {}),
      ...(mainnetToken ? { authToken: mainnetToken } : {})
    };
  }

  throw new CoverConfigError("Unsupported chainId for Grove storage.", 400, "UNSUPPORTED_CHAIN");
}

export function getPublicCoverConfig(options?: {
  walletAddress?: string | null;
  emergencyOffInDb?: boolean;
  usage?: { paidJobsCount: number; geminiCallsCount: number };
  dynamicPriceWei?: bigint | null;
}): CoverConfigResponse {
  const targetChainId = resolveActiveCoverChainId();
  const mainnetEnabled = isCoverMainnetEnabled();
  const tokenDecimals = parsePositiveInt(process.env.MIXTAPE_COVER_CRTVAI_DECIMALS, 18);
  const minConfirmations = parsePositiveInt(process.env.MIXTAPE_COVER_MIN_CONFIRMATIONS, 1);
  const chainName = targetChainId === BASE_MAINNET_CHAIN_ID ? "Base" : "Base Sepolia";

  if (!isCoverFeatureEnabled() || options?.emergencyOffInDb) {
    return {
      enabled: false,
      reason:
        isCoverEmergencyOffEnv() || options?.emergencyOffInDb
          ? "Mixtape cover generation is temporarily paused."
          : "Mixtape cover generation is currently disabled.",
      chainId: targetChainId,
      chainName,
      mainnetEnabled: false,
      tokenAddress: null,
      tokenSymbol: "CRTVAI",
      tokenDecimals,
      treasuryAddress: null,
      priceUsdcMicros: null,
      generatePriceWei: null,
      quoteTtlSeconds: QUOTE_TTL_SEC,
      minConfirmations
    };
  }

  try {
    const pilotMode = isCoverPilotMode(targetChainId);
    const allowlist = parseAllowedCoverWallets();
    if (
      (pilotMode || allowlist.configured) &&
      !isCoverWalletAllowed(options?.walletAddress, targetChainId)
    ) {
      return {
        enabled: false,
        reason: "Mixtape cover generation is currently in private pilot.",
        chainId: targetChainId,
        chainName,
        mainnetEnabled: false,
        tokenAddress: null,
        tokenSymbol: "CRTVAI",
        tokenDecimals,
        treasuryAddress: null,
        priceUsdcMicros: null,
        generatePriceWei: null,
        quoteTtlSeconds: QUOTE_TTL_SEC,
        minConfirmations,
        pilotMode: true
      };
    }

    const resolved = assertChainAllowed(targetChainId);
    const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY?.trim());
    const paidJobsUsed = options?.usage?.paidJobsCount;
    const geminiCallsUsed = options?.usage?.geminiCallsCount;
    const remainingPaidJobs =
      resolved.maxPaidJobs != null && typeof paidJobsUsed === "number"
        ? Math.max(0, resolved.maxPaidJobs - paidJobsUsed)
        : resolved.maxPaidJobs;

    return {
      enabled: hasGeminiKey,
      ...(hasGeminiKey
        ? {}
        : { reason: "Cover generator service is not configured (GEMINI_API_KEY)." }),
      chainId: resolved.chainId,
      chainName: resolved.chainName,
      mainnetEnabled: resolved.mainnetEnabled,
      tokenAddress: resolved.tokenAddress,
      tokenSymbol: resolved.tokenSymbol,
      tokenDecimals: resolved.tokenDecimals,
      treasuryAddress: resolved.treasuryAddress,
      pricingMode: resolved.pricingMode,
      priceUsdcMicros: resolved.priceUsdcMicros,
      generatePriceWei:
        resolved.generatePriceWei !== null
          ? String(resolved.generatePriceWei)
          : options?.dynamicPriceWei != null
            ? String(options.dynamicPriceWei)
            : null,
      quoteTtlSeconds: resolved.quoteTtlSeconds,
      minConfirmations: resolved.minConfirmations,
      pilotMode: resolved.pilotMode,
      pilotMaxPaidJobs: resolved.maxPaidJobs,
      ...(typeof paidJobsUsed === "number" ? { pilotPaidJobsUsed: paidJobsUsed } : {}),
      pilotRemainingPaidJobs: remainingPaidJobs,
      pilotMaxGeminiCalls: resolved.maxGeminiCalls,
      ...(typeof geminiCallsUsed === "number" ? { pilotGeminiCallsUsed: geminiCallsUsed } : {})
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Cover generation is unavailable.";
    return {
      enabled: false,
      reason: message,
      chainId: targetChainId,
      chainName,
      mainnetEnabled,
      tokenAddress: null,
      tokenSymbol: "CRTVAI",
      tokenDecimals,
      treasuryAddress: null,
      priceUsdcMicros: null,
      generatePriceWei: null,
      quoteTtlSeconds: QUOTE_TTL_SEC,
      minConfirmations
    };
  }
}

import { chain, isBaseSepolia } from "./chain";

export const ALCHEMY_WALLET_API_URL = "https://api.g.alchemy.com/v2";

export const WALLET_API_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "wallet_requestAccount",
  "wallet_listAccounts",
  "wallet_prepareCalls",
  "wallet_sendPreparedCalls",
  "wallet_getCallsStatus",
  "wallet_getCapabilities",
  "wallet_prepareSign",
  "wallet_formatSign",
  "wallet_createSession",
  "wallet_requestQuote_v0",
  "eth_chainId"
]);

export const PUBLIC_RPC_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "eth_call",
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBalance",
  "eth_getCode",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "net_version"
]);

export function extractAlchemyKeyFromRpcUrl(rpcUrl?: string): string {
  const raw = (rpcUrl || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (!parsed.hostname.toLowerCase().endsWith(".g.alchemy.com")) return "";
    const match = parsed.pathname.match(/^\/v2\/([^/?#]+)\/?$/);
    if (!match) return "";
    const key = decodeURIComponent(match[1]).trim();
    if (!key || key === "PLACEHOLDER_VALUE_NOT_SET") return "";
    return key;
  } catch {
    return "";
  }
}

export function getServerAlchemyApiKey(): string {
  const direct = (process.env.ALCHEMY_API_KEY || "").trim();
  if (direct) return direct;
  return extractAlchemyKeyFromRpcUrl(process.env.ALCHEMY_RPC_URL);
}

export function getServerAlchemyRpcUrl(): string {
  const explicitRpc = (process.env.ALCHEMY_RPC_URL || "").trim();
  if (explicitRpc) return explicitRpc;
  const apiKey = getServerAlchemyApiKey();
  if (apiKey) {
    const network = isBaseSepolia ? "base-sepolia" : "base-mainnet";
    return `https://${network}.g.alchemy.com/v2/${apiKey}`;
  }
  return chain.rpcUrls.default.http[0];
}

export function validateJsonRpcMethods(
  payload: unknown,
  allowedMethods: ReadonlySet<string>,
  maxBatch = 10
): { ok: true } | { ok: false; status: number; error: string } {
  const entries = Array.isArray(payload) ? payload : [payload];
  if (entries.length === 0) {
    return { ok: false, status: 400, error: "Empty JSON-RPC payload." };
  }
  if (entries.length > maxBatch) {
    return {
      ok: false,
      status: 400,
      error: `JSON-RPC batch exceeds limit of ${maxBatch}.`
    };
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, status: 400, error: "Invalid JSON-RPC request object." };
    }
    const method = (entry as { method?: unknown }).method;
    if (typeof method !== "string" || !method.trim()) {
      return { ok: false, status: 400, error: "JSON-RPC method is required." };
    }
    if (!allowedMethods.has(method)) {
      return { ok: false, status: 403, error: "RPC method is not allowed." };
    }
  }
  return { ok: true };
}

export function isSameOriginBrowserRequest(request: Request): boolean {
  const fetchSite = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") return false;

  const origin = (request.headers.get("origin") || "").trim();
  if (!origin) return true;

  try {
    const originHost = new URL(origin).host.toLowerCase();
    const requestHost = (
      request.headers.get("x-forwarded-host") ||
      request.headers.get("host") ||
      new URL(request.url).host
    )
      .split(",")[0]
      .trim()
      .toLowerCase();
    return Boolean(originHost && requestHost && originHost === requestHost);
  } catch {
    return false;
  }
}

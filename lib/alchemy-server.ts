import { getAddress, isAddress } from "viem";
import { chain, isBaseSepolia } from "./chain";
import { siteOrigin } from "./seo";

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

function normalizeHttpOrigin(candidate: string | null | undefined): string | null {
  const trimmed = (candidate || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Returns Mixtape's own validated Origin/Referer headers for server-to-server
 * Alchemy requests so keys configured with a website allowlist work cleanly
 * through server-side proxies without ever spoofing another domain.
 */
export function getServerAlchemyUpstreamHeaders(request?: Request): Record<string, string> {
  let resolved = normalizeHttpOrigin(process.env.ALCHEMY_ALLOWED_ORIGIN);

  if (!resolved && request) {
    const headerOrigin = normalizeHttpOrigin(request.headers.get("origin"));
    if (headerOrigin && isSameOriginBrowserRequest(request)) {
      resolved = headerOrigin;
    }
  }

  if (!resolved && request) {
    const host = (
      request.headers.get("x-forwarded-host") ||
      request.headers.get("host") ||
      ""
    )
      .split(",")[0]
      .trim();
    const rawProto = (request.headers.get("x-forwarded-proto") || "")
      .split(",")[0]
      .trim()
      .replace(/\/$/, "");
    const proto = rawProto === "http" || rawProto === "https" ? rawProto : "https";
    if (host) {
      resolved = normalizeHttpOrigin(`${proto}://${host}`);
    }
  }

  if (!resolved) {
    resolved = normalizeHttpOrigin(siteOrigin()) ?? "https://mixtape.creativeplatform.xyz";
  }

  return {
    Origin: resolved,
    Referer: `${resolved}/`
  };
}

/**
 * Resolves the deterministic Alchemy ModularAccountV2 (`sma-b`) smart account
 * address for a verified signer via server-side `wallet_requestAccount`. Works
 * for both counterfactual (undeployed) and deployed accounts.
 */
export async function resolveServerAlchemySmartAccount(
  signerAddress: string,
  request?: Request
): Promise<string | null> {
  if (!isAddress(signerAddress)) return null;
  const apiKey = getServerAlchemyApiKey();
  if (!apiKey) return null;

  try {
    const response = await fetch(ALCHEMY_WALLET_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...getServerAlchemyUpstreamHeaders(request)
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "wallet_requestAccount",
        params: [
          {
            signerAddress: getAddress(signerAddress),
            creationHint: { accountType: "sma-b" }
          }
        ]
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000)
    });

    const data = (await response.json().catch(() => null)) as {
      result?: { accountAddress?: string; address?: string };
      error?: { code?: number; message?: string };
    } | null;

    if (!response.ok || data?.error) {
      console.error("[alchemy-server] wallet_requestAccount failed", {
        status: response.status,
        errorCode: data?.error?.code,
        errorMessage:
          typeof data?.error?.message === "string"
            ? data.error.message.slice(0, 120)
            : undefined
      });
      return null;
    }

    const rawAddress = data?.result?.accountAddress ?? data?.result?.address;
    if (typeof rawAddress === "string" && isAddress(rawAddress)) {
      return getAddress(rawAddress);
    }
    return null;
  } catch (error) {
    console.error("[alchemy-server] wallet_requestAccount fetch failed", {
      name: error instanceof Error ? error.name : "Error"
    });
    return null;
  }
}

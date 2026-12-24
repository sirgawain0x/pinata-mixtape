export const AD_FREE_COOKIE_NAME = "crtv_ad_free";
export const AD_FREE_COOKIE_MAX_AGE = 3600;

export type CreativePassTier = "brand" | "pro" | "creator";

/**
 * Sovereign Base Mainnet (8453) Unlock Protocol locks owned by Creative TV's Safe
 * (see `crtv3/deployments/base-unlock-8453.json`).
 */
const DEFAULT_SOVEREIGN_LOCKS: Record<CreativePassTier, `0x${string}`> = {
  brand: "0x0CDb3E2F98a5347614d3590F9aF5A6411FdDd647",
  pro: "0x0D2993747cAca6456129551d798499B643348020",
  creator: "0xab0401164288e1F00a795cfCC5AbE51c35235686"
};

const COMPROMISED_LEGACY_LOCKS = new Set([
  "0xf7c4cd399395d80f9d61fde833849106775269c6",
  "0x13b818daf7016b302383737ba60c3a39fef231cf",
  "0x9c3744c96200a52d05a630d4aec0db707d7509be"
]);

const GET_HAS_VALID_KEY_SELECTOR = "0x6d8ea5b4";
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function resolveLock(raw: string | undefined, fallback: `0x${string}`): `0x${string}` {
  const trimmed = raw?.trim();
  if (!trimmed || !EVM_ADDRESS_RE.test(trimmed)) return fallback;
  if (COMPROMISED_LEGACY_LOCKS.has(trimmed.toLowerCase())) return fallback;
  return trimmed as `0x${string}`;
}

export const SOVEREIGN_CREATIVE_PASS_LOCKS: Array<{
  tier: CreativePassTier;
  address: `0x${string}`;
}> = [
  {
    tier: "brand",
    address: resolveLock(
      process.env.BASE_BRAND_LOCK_ADDRESS || process.env.NEXT_PUBLIC_BASE_BRAND_LOCK_ADDRESS,
      DEFAULT_SOVEREIGN_LOCKS.brand
    )
  },
  {
    tier: "pro",
    address: resolveLock(
      process.env.BASE_PRO_LOCK_ADDRESS || process.env.NEXT_PUBLIC_BASE_PRO_LOCK_ADDRESS,
      DEFAULT_SOVEREIGN_LOCKS.pro
    )
  },
  {
    tier: "creator",
    address: resolveLock(
      process.env.BASE_CREATOR_LOCK_ADDRESS || process.env.NEXT_PUBLIC_BASE_CREATOR_LOCK_ADDRESS,
      DEFAULT_SOVEREIGN_LOCKS.creator
    )
  }
];

function resolveBaseRpcUrl(): string {
  const alchemyKey = process.env.ALCHEMY_API_KEY?.trim();
  if (alchemyKey) return `https://base-mainnet.g.alchemy.com/v2/${alchemyKey}`;
  const custom =
    process.env.BASE_RPC_URL?.trim() || process.env.NEXT_PUBLIC_BASE_RPC_URL?.trim();
  if (custom) return custom;
  return "https://mainnet.base.org";
}

async function checkHasValidKey(
  rpcUrl: string,
  lockAddress: string,
  walletAddress: string
): Promise<boolean> {
  const padded = walletAddress.toLowerCase().slice(2).padStart(64, "0");
  const data = `${GET_HAS_VALID_KEY_SELECTOR}${padded}`;
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ to: lockAddress, data }, "latest"]
    }),
    signal: AbortSignal.timeout(5_000),
    cache: "no-store"
  });
  if (!res.ok) return false;
  const payload = (await res.json().catch(() => null)) as { result?: unknown } | null;
  if (typeof payload?.result !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(payload.result)) {
    return false;
  }
  return BigInt(payload.result) !== BigInt(0);
}

export async function hasActiveCreativePass(
  addresses: string[]
): Promise<{ adFree: boolean; tier: CreativePassTier | null }> {
  const unique = Array.from(
    new Set(
      addresses
        .map((addr) => addr.trim().toLowerCase())
        .filter((addr) => EVM_ADDRESS_RE.test(addr))
    )
  );
  if (unique.length === 0) return { adFree: false, tier: null };

  const rpcUrl = resolveBaseRpcUrl();
  for (const lock of SOVEREIGN_CREATIVE_PASS_LOCKS) {
    const checks = await Promise.all(
      unique.map((addr) => checkHasValidKey(rpcUrl, lock.address, addr).catch(() => false))
    );
    if (checks.some(Boolean)) {
      return { adFree: true, tier: lock.tier };
    }
  }
  return { adFree: false, tier: null };
}

export function buildAdFreeSetCookieHeader(request: Request, active: boolean): string {
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const hostHeader = forwardedHost || request.headers.get("host") || "";
  const hostname = hostHeader.split(":")[0].toLowerCase();
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const isHttps = forwardedProto === "https" || request.url.startsWith("https://");
  const isCreativeDomain =
    hostname === "creativeplatform.xyz" || hostname.endsWith(".creativeplatform.xyz");

  const parts = [
    `${AD_FREE_COOKIE_NAME}=${active ? "1" : ""}`,
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${active ? AD_FREE_COOKIE_MAX_AGE : 0}`
  ];
  if (isCreativeDomain) {
    parts.push("Domain=.creativeplatform.xyz", "Secure");
  } else if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function hasAdFreeCookieHeader(cookieHeader: string | null): boolean {
  if (!cookieHeader) return false;
  return /(?:^|;\s*)crtv_ad_free=1(?:;|$)/.test(cookieHeader);
}

export function stripAdSenseScript(html: string): string {
  return html.replace(
    /<script\b[^>]*src=["']https:\/\/pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js[^"']*["'][^>]*>\s*<\/script>\s*/gi,
    ""
  );
}

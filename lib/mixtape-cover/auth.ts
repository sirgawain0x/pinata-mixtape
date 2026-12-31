import { getAddress, isAddress, type Address } from "viem";
import { getCurrentCreator } from "../auth";
import {
  assertWalletOwnedBySigner,
  extractBearerToken,
  getLinkedEthereumAddresses,
  verifyPrivyAccessToken
} from "../privy-server";
import { upsertCreatorByWallet, type Creator } from "../stations";

export type CoverAuthContext = {
  creator: Creator;
  walletAddress: Address;
};

/**
 * Authenticates cover API callers via Mixtape's existing Privy session cookie
 * or Privy access bearer token, binding every request to a verified wallet.
 */
export async function resolveCoverCreator(request: Request): Promise<CoverAuthContext> {
  const sessionCreator = await getCurrentCreator();
  if (sessionCreator && isAddress(sessionCreator.walletAddress)) {
    return {
      creator: sessionCreator,
      walletAddress: getAddress(sessionCreator.walletAddress)
    };
  }

  const token = extractBearerToken(request);
  if (!token) {
    throw Object.assign(new Error("Sign in with Privy to generate a cover."), {
      status: 401,
      code: "UNAUTHORIZED"
    });
  }

  const { user } = await verifyPrivyAccessToken(token);
  const linked = getLinkedEthereumAddresses(user);
  if (linked.size === 0) {
    throw Object.assign(new Error("No EVM wallet linked to this Privy account."), {
      status: 403,
      code: "NO_LINKED_WALLET"
    });
  }

  const requestedWallet = request.headers.get("x-mixtape-wallet")?.trim() || "";
  if (requestedWallet) {
    if (!isAddress(requestedWallet)) {
      throw Object.assign(new Error("Invalid x-mixtape-wallet address."), {
        status: 400,
        code: "INVALID_WALLET"
      });
    }
    const target = getAddress(requestedWallet);
    if (!linked.has(target.toLowerCase())) {
      const primarySigner = [...linked][0]!;
      await assertWalletOwnedBySigner(target, getAddress(primarySigner), request);
    }
    const creator = await upsertCreatorByWallet(target);
    return { creator, walletAddress: target };
  }

  const fallbackAddress =
    user.wallet?.address && isAddress(user.wallet.address)
      ? getAddress(user.wallet.address)
      : getAddress([...linked][0]!);
  const creator = await upsertCreatorByWallet(fallbackAddress);
  return { creator, walletAddress: fallbackAddress };
}

/**
 * Attempts to resolve the signed-in cover creator without throwing on missing/invalid auth.
 * Used by GET /api/mixtape-cover/config so private pilot details are only shown to allowlisted wallets.
 */
export async function resolveOptionalCoverCreator(
  request: Request
): Promise<CoverAuthContext | null> {
  try {
    return await resolveCoverCreator(request);
  } catch {
    return null;
  }
}

export function errorStatusAndPayload(error: unknown, fallbackMessage = "Server error") {
  const err = error as Error & { status?: number; code?: string };
  const status = typeof err?.status === "number" ? err.status : 500;
  const code = typeof err?.code === "string" ? err.code : status >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST";
  const message = status >= 500 ? fallbackMessage : err?.message || fallbackMessage;
  return { status, body: { error: message, code } };
}

import { createPublicClient, erc20Abi, fallback, formatUnits, getAddress, http } from "viem";
import { getCurrentCreator } from "../../../../lib/auth";
import { getServerAlchemyUpstreamHeaders } from "../../../../lib/alchemy-server";
import { chain, chainId, getAlchemyRpcUrl } from "../../../../lib/chain";
import { token, usdc } from "../../../../lib/crtvai";
import { rateLimitHit } from "../../../../lib/rate-limit";

export async function GET() {
  const creator = await getCurrentCreator();
  if (!creator) return Response.json({ error: "Sign in first." }, { status: 401 });
  if (chainId !== 8453) return Response.json({ error: "Base mainnet required." }, { status: 503 });
  if (!rateLimitHit("balances:" + creator.id, 30, 60000)) {
    return Response.json({ error: "Please wait a minute." }, { status: 429 });
  }

  const address = getAddress(creator.walletAddress);
  const endpoints = [...new Set([getAlchemyRpcUrl(), chain.rpcUrls.default.http[0]])];
  const upstreamHeaders = getServerAlchemyUpstreamHeaders();
  const client = createPublicClient({
    chain,
    transport: fallback(endpoints.map(url => http(url, {
      retryCount: 0,
      timeout: 5000,
      fetchOptions: {
        cache: "no-store",
        ...(url.includes(".g.alchemy.com") ? { headers: upstreamHeaders } : {})
      }
    })), { retryCount: 1 })
  });
  try {
    if (await client.getChainId() !== chain.id) throw Error("Network mismatch");
    const balanceOf = (asset: typeof usdc | typeof token) => ({
      address: asset, abi: erc20Abi, functionName: "balanceOf", args: [address]
    } as const);
    const [eth, [dollars, credits]] = await Promise.all([
      client.getBalance({ address }),
      client.multicall({
        allowFailure: false,
        contracts: [balanceOf(usdc), balanceOf(token)]
      })
    ]);
    return Response.json({
      address, USDC: formatUnits(dollars, 6), CRTVAI: formatUnits(credits, 18), ETH: formatUnits(eth, 18)
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return Response.json({ error: "Balances unavailable. Try refreshing." }, { status: 503 });
  }
}

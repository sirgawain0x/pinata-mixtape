import { base, baseSepolia } from "viem/chains";

export const chainId = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? 8453);
export const chain = chainId === 84532 ? baseSepolia : base;
export const isBaseSepolia = chainId === 84532;

export const ALCHEMY_WALLET_PROXY_PATH = "/app/api/alchemy/wallet";
export const ALCHEMY_RPC_PROXY_PATH = "/app/api/alchemy/rpc";

export function getAlchemyRpcUrl(): string {
  if (typeof window !== "undefined") {
    return ALCHEMY_RPC_PROXY_PATH;
  }
  const explicitRpc = (process.env.ALCHEMY_RPC_URL || "").trim();
  if (explicitRpc) return explicitRpc;
  const apiKey = (process.env.ALCHEMY_API_KEY || "").trim();
  if (apiKey) {
    const network = isBaseSepolia ? "base-sepolia" : "base-mainnet";
    return `https://${network}.g.alchemy.com/v2/${apiKey}`;
  }
  return chain.rpcUrls.default.http[0];
}

export const alchemyPolicyId = process.env.NEXT_PUBLIC_ALCHEMY_POLICY_ID;

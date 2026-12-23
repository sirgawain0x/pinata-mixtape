import { base, baseSepolia } from "viem/chains";

export const chainId = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? 8453);
export const chain = chainId === 84532 ? baseSepolia : base;
export const isBaseSepolia = chainId === 84532;

export function getAlchemyApiKey(): string {
  const publicKey = (process.env.NEXT_PUBLIC_ALCHEMY_API_KEY || "").trim();
  if (publicKey) return publicKey;
  return (process.env.ALCHEMY_API_KEY || "").trim();
}

export function getAlchemyWalletTransportConfig(
  apiKey: string = getAlchemyApiKey()
): { apiKey: string } {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error(
      "Alchemy API key is not configured (set NEXT_PUBLIC_ALCHEMY_API_KEY)."
    );
  }
  return { apiKey: trimmed };
}

export function getAlchemyRpcUrl(): string {
  if (process.env.ALCHEMY_RPC_URL) return process.env.ALCHEMY_RPC_URL;
  const network = isBaseSepolia ? "base-sepolia" : "base-mainnet";
  const key = getAlchemyApiKey() || "PLACEHOLDER_VALUE_NOT_SET";
  return `https://${network}.g.alchemy.com/v2/${key}`;
}

export const alchemyPolicyId = process.env.NEXT_PUBLIC_ALCHEMY_POLICY_ID;

import { encodeFunctionData, erc20Abi, parseAbi, type Address } from "viem";

// Base mainnet, matching Creative Pixels src/config/metoken.ts.
export const token = "0xecb695544a3d2a64d579b3828f3f60f6932f4846";
export const diamond = "0xba5502db2ac2cbff189965e991c07109b14eb3f5";
export const vault = "0xd4b3f4d2c44feba751f30e19d7e1047a29ee085d";
export const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const curveAbi = parseAbi([
  "function calculateMeTokensMinted(address meToken,uint256 assetsDeposited) view returns (uint256)",
  "function mint(address meToken,uint256 assetsDeposited,address recipient)"
]);

export type Quote = {
  id: string; payer: Address; treasury: Address; amount: string;
  balance: string; usdcBalance: string; mintEstimate: string; expires: number;
};

export function purchaseCalls(quote: Quote, topUp: boolean) {
  if (!topUp) return [{ to: token as Address, data: encodeFunctionData({
    abi: erc20Abi, functionName: "transfer", args: [quote.treasury, BigInt(quote.amount)]
  }) }];
  return [
    { to: usdc as Address, data: encodeFunctionData({
      abi: erc20Abi, functionName: "approve", args: [vault, BigInt(1_000_000)]
    }) },
    { to: diamond as Address, data: encodeFunctionData({
      abi: curveAbi, functionName: "mint", args: [token, BigInt(1_000_000), quote.payer]
    }) }
  ];
}

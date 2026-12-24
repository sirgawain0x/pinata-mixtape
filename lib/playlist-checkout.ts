import { createPublicClient, fallback, erc20Abi, getAddress, http, isAddress, parseEventLogs, zeroAddress, type Address, type Hex, type TransactionReceipt } from "viem";
import { base } from "viem/chains";
import { chainId, getAlchemyRpcUrl } from "./chain";
import { curveAbi, diamond, token, usdc, vault, type Quote } from "./crtvai";
import { METOKENS_ABI } from "./metokens";
import { sqlGet, sqlRun } from "./sql-bridge";

export function treasuryAddress() {
  const address = process.env.MIXTAPE_CRTVAI_TREASURY?.trim();
  return chainId === base.id && address && isAddress(address) && address !== zeroAddress
    ? getAddress(address) : null;
}

type Order = { id: string; treasury: string; amount: string; start_block: number; expires: number; tx: string | null };

export function paymentLog(order: Order, payer: Address, receipt: Pick<TransactionReceipt, "logs" | "status" | "blockNumber">, timestamp: number) {
  if (receipt.status !== "success" || receipt.blockNumber <= BigInt(order.start_block)
    || timestamp > order.expires + 825 || payer.toLowerCase() === order.treasury.toLowerCase()) return undefined;
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs }).find(log =>
    log.address.toLowerCase() === token && log.args.from.toLowerCase() === payer.toLowerCase()
    && log.args.to.toLowerCase() === order.treasury.toLowerCase() && log.args.value === BigInt(order.amount));
}

export async function checkout(creator: { id: number; walletAddress: string }, treasury: Address, proof?: {id: string; hash: Hex}) {
  const payer = getAddress(creator.walletAddress);
  const endpoints = [...new Set([getAlchemyRpcUrl(), base.rpcUrls.default.http[0]])];
  const client = createPublicClient({
    chain: base,
    transport: fallback(endpoints.map(url => http(url, {
      retryCount: 0, timeout: 5000, fetchOptions: { cache: "no-store" }
    })), { retryCount: 1 })
  });
  if (await client.getChainId() !== base.id || payer === treasury) throw Error("Invalid payment configuration");
  if (proof) {
    const order = await sqlGet<Order>("SELECT * FROM playlist_ai_orders WHERE id=? AND creator_id=?", [proof.id, creator.id]);
    if (!order) return false;
    const hash = proof.hash.toLowerCase() as Hex;
    if (order.tx) return order.tx.startsWith(hash + ":");
    const receipt = await client.waitForTransactionReceipt({ hash, confirmations: 3, timeout: 20000 });
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    const log = paymentLog(order, payer, receipt, Number(block.timestamp));
    if (block.hash !== receipt.blockHash || log?.logIndex == null) return false;
    const result = await sqlRun("UPDATE OR IGNORE playlist_ai_orders SET tx=? WHERE id=? AND tx IS NULL", [hash + ":" + log.logIndex, order.id]);
    return result.changes === 1;
  }

  const block = await client.getBlock();
  if (Math.abs(Date.now() / 1000 - Number(block.timestamp)) > 30) throw Error("Stale RPC");
  // Read the curve, hub and balances in one snapshot without requiring archive access.
  const mint = (deposit: bigint) => ({
    address: diamond, abi: curveAbi, functionName: "calculateMeTokensMinted", args: [token, deposit]
  } as const);
  const balanceOf = (address: Address) => ({
    address, abi: erc20Abi, functionName: "balanceOf", args: [payer]
  } as const);
  const [amount, balance, usdcBalance, mintEstimate, hub] = await client.multicall({
    allowFailure: false,
    contracts: [
      mint(BigInt(50_000)), balanceOf(token), balanceOf(usdc), mint(BigInt(1_000_000)),
      { address: diamond, abi: METOKENS_ABI, functionName: "getHubInfo", args: [BigInt(2)] }
    ]
  });
  if (!hub.active || hub.vault.toLowerCase() !== vault || hub.asset.toLowerCase() !== usdc) throw Error("Hub mismatch");
  if (amount <= BigInt(0) || mintEstimate <= BigInt(0)) throw Error("Invalid curve quote");
  const id = crypto.randomUUID();
  const expires = Number(block.timestamp) + 75;
  await sqlRun("INSERT INTO playlist_ai_orders(id,creator_id,treasury,amount,start_block,expires) VALUES(?,?,?,?,?,?)",
    [id, creator.id, treasury, String(amount), Number(block.number), expires]);
  return { id, treasury, payer, amount: String(amount), balance: String(balance),
    usdcBalance: String(usdcBalance), mintEstimate: String(mintEstimate), expires } satisfies Quote;
}

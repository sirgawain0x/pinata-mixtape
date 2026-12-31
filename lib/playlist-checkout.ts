import { createPublicClient, fallback, erc20Abi, getAddress, http, isAddress, parseEventLogs, zeroAddress, type Address, type Hex, type TransactionReceipt } from "viem";
import { base } from "viem/chains";
import { chainId, getAlchemyRpcUrl } from "./chain";
import { curveAbi, diamond, token, usdc, vault, type Quote } from "./crtvai";
import { dbReady, getLibsqlClient, getSqliteDatabase, useLibsql } from "./db";
import { METOKENS_ABI } from "./metokens";
import { sqlGet, sqlRun, txGet, txRun } from "./sql-bridge";

function isConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const code = (error as { code?: string })?.code ?? "";
  return (
    code.startsWith("SQLITE_CONSTRAINT") ||
    message.includes("UNIQUE constraint failed") ||
    message.includes("PRIMARY KEY constraint failed")
  );
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const code = (error as { code?: string })?.code ?? "";
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    message.includes("SQLITE_BUSY") ||
    message.includes("database is locked")
  );
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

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

/**
 * Atomically claims a verified ERC-20 receipt for a playlist AI order inside the shared
 * `paid_tx_receipts` cross-feature ledger so the same tx/log cannot be replayed by
 * `mixtape_cover` or any other paid feature under concurrent requests.
 */
export async function claimPlaylistOrderReceipt(params: {
  orderId: string;
  chainId: number;
  txHash: Hex;
  logIndex: number;
  walletAddress: Address;
  tokenAddress: string;
  amountWei: string;
  blockNumber: number;
  blockTimeSec: number;
  nowMs?: number;
}): Promise<boolean> {
  const normalizedTx = params.txHash.toLowerCase();
  const txKey = `${normalizedTx}:${params.logIndex}`;
  const wallet = params.walletAddress.toLowerCase();
  const tokenAddr = params.tokenAddress.toLowerCase();
  const nowMs = params.nowMs ?? Date.now();

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await dbReady();
      if (useLibsql()) {
        const tx = await getLibsqlClient().transaction("write");
        let settled = false;
        try {
          const existingReceipt = await txGet<{ feature: string; reference_id: string }>(
            tx,
            "SELECT feature, reference_id FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = ?",
            [params.chainId, normalizedTx, params.logIndex]
          );
          if (existingReceipt) {
            await tx.rollback();
            settled = true;
            return (
              existingReceipt.feature === "playlist_ai" &&
              existingReceipt.reference_id === params.orderId
            );
          }

          await txRun(
            tx,
            `INSERT INTO paid_tx_receipts (
              chain_id, tx_hash, log_index, feature, reference_id,
              wallet_address, token_address, amount_wei, block_number, block_time_sec, claimed_at
            ) VALUES (?, ?, ?, 'playlist_ai', ?, ?, ?, ?, ?, ?, ?)`,
            [
              params.chainId,
              normalizedTx,
              params.logIndex,
              params.orderId,
              wallet,
              tokenAddr,
              params.amountWei,
              params.blockNumber,
              params.blockTimeSec,
              nowMs
            ]
          );

          const updated = await txRun(
            tx,
            "UPDATE playlist_ai_orders SET tx = ? WHERE id = ? AND tx IS NULL",
            [txKey, params.orderId]
          );
          if (updated.changes !== 1) {
            await tx.rollback();
            settled = true;
            return false;
          }

          await tx.commit();
          settled = true;
          return true;
        } finally {
          if (!settled) {
            await tx.rollback().catch(() => {});
          }
          tx.close();
        }
      }

      const db = getSqliteDatabase();
      let claimed = false;
      const runTx = db.transaction(() => {
        const existingReceipt = db
          .prepare(
            "SELECT feature, reference_id FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = ?"
          )
          .get(params.chainId, normalizedTx, params.logIndex) as
          | { feature: string; reference_id: string }
          | undefined;
        if (existingReceipt) {
          claimed =
            existingReceipt.feature === "playlist_ai" &&
            existingReceipt.reference_id === params.orderId;
          return;
        }

        db.prepare(
          `INSERT INTO paid_tx_receipts (
            chain_id, tx_hash, log_index, feature, reference_id,
            wallet_address, token_address, amount_wei, block_number, block_time_sec, claimed_at
          ) VALUES (?, ?, ?, 'playlist_ai', ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          params.chainId,
          normalizedTx,
          params.logIndex,
          params.orderId,
          wallet,
          tokenAddr,
          params.amountWei,
          params.blockNumber,
          params.blockTimeSec,
          nowMs
        );

        const result = db
          .prepare("UPDATE playlist_ai_orders SET tx = ? WHERE id = ? AND tx IS NULL")
          .run(txKey, params.orderId);
        if (result.changes !== 1) {
          throw new Error("ORDER_ALREADY_CLAIMED");
        }
        claimed = true;
      });
      try {
        runTx.immediate();
      } catch (err) {
        if (err instanceof Error && err.message === "ORDER_ALREADY_CLAIMED") {
          return false;
        }
        throw err;
      }
      return claimed;
    } catch (error) {
      if (isConstraintError(error)) {
        const existing = await sqlGet<{ feature: string; reference_id: string }>(
          "SELECT feature, reference_id FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = ?",
          [params.chainId, normalizedTx, params.logIndex]
        );
        return Boolean(
          existing &&
            existing.feature === "playlist_ai" &&
            existing.reference_id === params.orderId
        );
      }
      if (isBusyError(error) && attempt < 5) {
        await sleep(10 + Math.floor(Math.random() * 30));
        continue;
      }
      throw error;
    }
  }
  return false;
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
    return claimPlaylistOrderReceipt({
      orderId: order.id,
      chainId: base.id,
      txHash: hash,
      logIndex: Number(log.logIndex),
      walletAddress: payer,
      tokenAddress: token,
      amountWei: order.amount,
      blockNumber: Number(receipt.blockNumber),
      blockTimeSec: Number(block.timestamp)
    });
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

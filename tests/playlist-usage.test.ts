import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getSqliteDatabase } from "../lib/db";
import { sqlRun } from "../lib/sql-bridge";
import { erc20Abi, encodeEventTopics, encodeAbiParameters, type TransactionReceipt } from "viem";
import { paymentLog } from "../lib/playlist-checkout";
import { token, usdc, vault } from "../lib/crtvai";
import { hasCredit, remainingUses, withPlaylistUsage } from "../lib/playlist-usage";

test("playlist requests share three lifetime uses, with a membership override", async t => {
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  delete process.env.VERCEL;
  const cwd = process.cwd();
  const directory = await mkdtemp(path.join(tmpdir(), "playlist-usage-"));
  process.chdir(directory);
  t.after(async () => {
    getSqliteDatabase().close();
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  });
  await sqlRun("INSERT INTO creators (id, wallet_address) VALUES (1, 'one'), (2, 'two')");
  await withPlaylistUsage(1, async () => new Response(null, { status: 502 }));
  await assert.rejects(withPlaylistUsage(1, async () => { throw Error("offline"); }));
  assert.equal(await remainingUses(1), 3);
  let calls = 0;
  const request = () => withPlaylistUsage(1, async () => Response.json(++calls));
  const results = await Promise.all(Array.from({ length: 10 }, request));
  assert.equal(calls, 3);
  assert.equal(results.filter(r => r.status === 403).length, 7);
  assert.equal(await remainingUses(2), 3);
  await sqlRun("UPDATE playlist_ai_usage SET member = 1 WHERE creator_id = 1");
  assert.equal(await remainingUses(1), null);
  assert.ok((await request()).ok);
  await sqlRun("UPDATE playlist_ai_usage SET member = 0 WHERE creator_id = 1");
  assert.equal(await remainingUses(1), 0);
  assert.equal((await request()).status, 403);

  await sqlRun(`INSERT INTO playlist_ai_orders(id, creator_id, treasury, amount, start_block, expires, tx)
    VALUES ('a',1,'treasury','10',1,2,'receipt:1')`);
  await assert.rejects(sqlRun(`INSERT INTO playlist_ai_orders(id, creator_id, treasury, amount, start_block, expires, tx)
    VALUES ('b',2,'treasury','10',1,2,'receipt:1')`));
  assert.equal(await hasCredit(2), false);
  await withPlaylistUsage(1, async () => new Response(null, { status: 502 }));
  assert.equal(await hasCredit(1), true);
  const paid = await Promise.all(Array.from({length: 8}, request));
  assert.equal(paid.filter(r => r.ok).length, 1);
  assert.equal(await hasCredit(1), false);
});

test("CRTVAI receipts require the right token, amount, payer, recipient and block window", () => {
  const order = { id: "a", treasury: vault, amount: "10", start_block: 5, expires: 100, tx: null };
  const log = {address: token, logIndex: 1,
    topics: encodeEventTopics({abi: erc20Abi, eventName: "Transfer", args: {from: usdc, to: vault}}),
    data: encodeAbiParameters([{type:"uint256"}], [BigInt(10)])
  } as unknown as TransactionReceipt["logs"][number];
  const receipt = {blockNumber: BigInt(6), status: "success" as const, logs: [log]};
  assert.equal(paymentLog(order, usdc, receipt, 101)?.logIndex, 1);
  assert.equal(paymentLog(order, token, receipt, 101), undefined);
  assert.equal(paymentLog({...order, treasury: token}, usdc, receipt, 101), undefined);
  assert.equal(paymentLog({...order, amount: "11"}, usdc, receipt, 101), undefined);
  assert.equal(paymentLog(order, usdc, {...receipt, logs:[{...log,address:usdc}]}, 101), undefined);
  assert.equal(paymentLog(order, usdc, {...receipt, status:"reverted"}, 101), undefined);
  assert.equal(paymentLog(order, usdc, {...receipt, blockNumber:BigInt(5)}, 101), undefined);
  assert.equal(paymentLog(order, usdc, receipt, 926), undefined);
});

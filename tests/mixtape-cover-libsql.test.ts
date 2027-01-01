import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { Hex } from "viem";
import { getLibsqlClient, useLibsql } from "../lib/db";
import { BASE_MAINNET_CHAIN_ID, BASE_SEPOLIA_CHAIN_ID, type ResolvedCoverChainConfig } from "../lib/mixtape-cover/config";
import {
  FINAL_UNPAID_RELEASE_REASON,
  reconcileExpiredCoverQuoteOnChain,
  type MinimalReconciliationRpcClient
} from "../lib/mixtape-cover/crtvai-verifier";
import {
  claimPaidCoverJob,
  createCoverQuote,
  getActiveReusableCoverQuote,
  getCoverDraftForWallet,
  listPendingSubmittedQuotes,
  listRecoverableCoverJobs,
  recordQuoteSubmittedTx,
  releaseCoverQuoteReservation,
  reserveAndCreateCoverQuote,
  reserveGeminiCallBudget
} from "../lib/mixtape-cover/db";
import { reconcileExpiredCoverQuotes } from "../lib/mixtape-cover/reconcile";
import { CoverProviderError } from "../lib/mixtape-cover/gemini";
import { commitCoverJobToGrove } from "../lib/mixtape-cover/grove-commit";
import { executeCoverJobGeneration } from "../lib/mixtape-cover/runner";
import { claimPlaylistOrderReceipt } from "../lib/playlist-checkout";
import { sqlAll, sqlRun } from "../lib/sql-bridge";

const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const TREASURY = "0x2222222222222222222222222222222222222222" as const;
const WALLET_A = "0x3333333333333333333333333333333333333333" as const;
const WALLET_B = "0x4444444444444444444444444444444444444444" as const;
const WALLET_C = "0x5555555555555555555555555555555555555555" as const;
const WALLET_D = "0x6666666666666666666666666666666666666666" as const;
const TX_1 = `0x${"a".repeat(64)}` as Hex;
const TX_2 = `0x${"b".repeat(64)}` as Hex;
const TX_3 = `0x${"c".repeat(64)}` as Hex;
const TX_4 = `0x${"d".repeat(64)}` as Hex;
const BLOCK_HASH = `0x${"e".repeat(64)}` as Hex;

let tempDir = "";
let isRemoteTurso = false;

before(async () => {
  const remoteUrl = process.env.TEST_TURSO_DATABASE_URL?.trim();
  const remoteToken = process.env.TEST_TURSO_AUTH_TOKEN?.trim();
  if (remoteUrl && remoteToken) {
    process.env.TURSO_DATABASE_URL = remoteUrl;
    process.env.TURSO_AUTH_TOKEN = remoteToken;
    isRemoteTurso = !remoteUrl.startsWith("file:");
  } else {
    tempDir = await mkdtemp(path.join(tmpdir(), "mixtape-cover-libsql-"));
    process.env.TURSO_DATABASE_URL = `file:${path.join(tempDir, "turso.db")}`;
    process.env.TURSO_AUTH_TOKEN = "local-libsql-test-token";
  }
  assert.equal(useLibsql(), true, "test must exercise the real @libsql/client path");

  await sqlRun(
    "INSERT OR IGNORE INTO creators (id, wallet_address) VALUES (1, ?), (2, ?), (3, ?), (4, ?)",
    [
      WALLET_A.toLowerCase(),
      WALLET_B.toLowerCase(),
      WALLET_C.toLowerCase(),
      WALLET_D.toLowerCase()
    ]
  );
  // Match remote Turso's WAL journal mode when exercising local @libsql/client file: URLs.
  if (!isRemoteTurso) {
    await getLibsqlClient().execute("PRAGMA journal_mode = WAL");
  }
});

beforeEach(async () => {
  await sqlRun("DELETE FROM mixtape_cover_provider_calls");
  await sqlRun("DELETE FROM mixtape_cover_drafts");
  await sqlRun("DELETE FROM mixtape_cover_jobs");
  await sqlRun("DELETE FROM mixtape_cover_quotes");
  await sqlRun("DELETE FROM paid_tx_receipts");
  await sqlRun("DELETE FROM playlist_ai_orders");
});

after(async () => {
  if (useLibsql()) {
    getLibsqlClient().close();
  }
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("libSQL concurrent cross-quote and cross-feature replay prevention allows one winner", async () => {
  const q1 = await createCoverQuote({
    creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });
  const q2 = await createCoverQuote({
    creatorId: 2, walletAddress: WALLET_B, chainId: BASE_SEPOLIA_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });

  const [r1, r2] = await Promise.all([
    claimPaidCoverJob({ quote: q1, txHash: TX_1, logIndex: 0, blockNumber: 102, blockTimeSec: 1050, prompt: "A", title: "A", maxRetries: 3, maxUncertainTimeouts: 1 }),
    claimPaidCoverJob({ quote: q2, txHash: TX_1, logIndex: 0, blockNumber: 102, blockTimeSec: 1050, prompt: "B", title: "B", maxRetries: 3, maxUncertainTimeouts: 1 })
  ]);
  assert.equal([r1, r2].filter((r) => r.outcome === "claimed").length, 1);
  assert.equal([r1, r2].filter((r) => r.outcome === "conflict" && r.code === "TX_ALREADY_USED").length, 1);

  const q3 = await createCoverQuote({
    creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });
  await sqlRun(
    `INSERT INTO playlist_ai_orders (id, creator_id, treasury, amount, start_block, expires)
     VALUES ('ord-libsql-race', 1, ?, '1000', 100, 1300)`,
    [TREASURY.toLowerCase()]
  );

  const [coverRace, playlistRace] = await Promise.all([
    claimPaidCoverJob({ quote: q3, txHash: TX_2, logIndex: 1, blockNumber: 105, blockTimeSec: 1100, prompt: "Cover", title: "C", maxRetries: 3, maxUncertainTimeouts: 1 }),
    claimPlaylistOrderReceipt({
      orderId: "ord-libsql-race", chainId: BASE_SEPOLIA_CHAIN_ID, txHash: TX_2, logIndex: 1,
      walletAddress: WALLET_A, tokenAddress: TOKEN, amountWei: "1000",
      blockNumber: 105, blockTimeSec: 1100
    })
  ]);

  assert.equal((coverRace.outcome === "claimed") !== playlistRace, true);
  const ledgerRows = await sqlAll<{ feature: string }>(
    "SELECT feature FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = 1",
    [BASE_SEPOLIA_CHAIN_ID, TX_2.toLowerCase()]
  );
  assert.equal(ledgerRows.length, 1);
});

test("libSQL full recovery flow: paid failure -> refresh -> free retry -> draft recovery -> idempotent Grove commit", async () => {
  const q = await createCoverQuote({
    creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });
  await recordQuoteSubmittedTx({
    quoteId: q.quote_id,
    walletAddress: WALLET_A,
    txHash: TX_3,
    nowSec: 1120,
    prompt: "Neon cassette libSQL test",
    title: "Turso Tape"
  });
  const pendingBeforeClaim = await listPendingSubmittedQuotes(
    WALLET_A,
    BASE_SEPOLIA_CHAIN_ID,
    1200,
    3600
  );
  assert.equal(pendingBeforeClaim.length, 1);
  assert.equal(pendingBeforeClaim[0]!.prompt, "Neon cassette libSQL test");

  const claim = await claimPaidCoverJob({
    quote: q, txHash: TX_3, logIndex: 0, blockNumber: 108, blockTimeSec: 1150,
    prompt: "Neon cassette libSQL test", title: "Turso Tape",
    maxRetries: 3, maxUncertainTimeouts: 1
  });
  assert.equal(claim.outcome, "claimed");
  assert.equal(
    (await listPendingSubmittedQuotes(WALLET_A, BASE_SEPOLIA_CHAIN_ID, 1200, 3600)).length,
    0
  );
  if (claim.outcome !== "claimed") return;
  const jobId = claim.job.job_id;
  const config = {
    chainId: BASE_SEPOLIA_CHAIN_ID,
    maxGeminiCalls: null,
    leaseTtlMs: 200,
    leaseRenewIntervalMs: 40,
    geminiTimeoutMs: 2000,
    draftTtlMs: 60_000
  };

  const failed = await executeCoverJobGeneration({
    jobId, walletAddress: WALLET_A, config,
    deps: { generateImpl: async () => { throw new CoverProviderError("Upstream 502", "PROVIDER_ERROR", false); } }
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.retryable, true);

  const recoverable1 = await listRecoverableCoverJobs(WALLET_A, BASE_SEPOLIA_CHAIN_ID);
  assert.equal(recoverable1.length, 1);
  assert.equal(recoverable1[0]!.status, "failed_retryable");

  const imgBase64 = Buffer.from("libsql-recovered-cover").toString("base64");
  const retried = await executeCoverJobGeneration({
    jobId, walletAddress: WALLET_A, config,
    deps: { generateImpl: async () => ({ base64: imgBase64, mimeType: "image/jpeg" }) }
  });
  assert.equal(retried.ok, true);

  const recoverable2 = await listRecoverableCoverJobs(WALLET_A, BASE_SEPOLIA_CHAIN_ID);
  assert.equal(recoverable2.length, 1);
  assert.equal(recoverable2[0]!.status, "succeeded");
  assert.equal((await getCoverDraftForWallet(jobId, WALLET_A))?.image_base64, imgBase64);

  let uploads = 0;
  const c1 = await commitCoverJobToGrove({
    jobId, walletAddress: WALLET_A,
    uploaderOverride: async () => {
      uploads++;
      return { uri: "lens://libsql-cover", storageKey: "libsql-cover", url: "https://api.grove.storage/libsql-cover" };
    }
  });
  const c2 = await commitCoverJobToGrove({
    jobId, walletAddress: WALLET_A,
    uploaderOverride: async () => {
      uploads++;
      throw new Error("should not upload twice");
    }
  });
  assert.equal(uploads, 1);
  assert.equal(c1.ok && !c1.result.alreadyCommitted, true);
  assert.equal(c2.ok && c2.result.alreadyCommitted, true);
  assert.equal((await sqlAll("SELECT * FROM paid_tx_receipts")).length, 1);
  assert.equal((await listRecoverableCoverJobs(WALLET_A, BASE_SEPOLIA_CHAIN_ID)).length, 0);
});

test("libSQL atomic pilot cap (maxPaidJobs=1) and atomic Gemini call budget cap", async () => {
  const q1 = await createCoverQuote({
    creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });
  const q2 = await createCoverQuote({
    creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });

  const [r1, r2] = await Promise.all([
    claimPaidCoverJob({
      quote: q1, txHash: TX_1, logIndex: 0, blockNumber: 102, blockTimeSec: 1050,
      prompt: "Pilot 1", title: "P1", maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 1
    }),
    claimPaidCoverJob({
      quote: q2, txHash: TX_2, logIndex: 0, blockNumber: 102, blockTimeSec: 1050,
      prompt: "Pilot 2", title: "P2", maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 1
    })
  ]);
  assert.equal([r1, r2].filter((r) => r.outcome === "claimed").length, 1);
  assert.equal(
    [r1, r2].filter((r) => r.outcome === "conflict" && r.code === "PILOT_LIMIT_REACHED").length,
    1
  );

  // Concurrent Gemini budget reservations with maxCalls=1 allow exactly 1 call.
  const [b1, b2] = await Promise.all([
    reserveGeminiCallBudget({
      chainId: BASE_MAINNET_CHAIN_ID,
      jobId: "job-1",
      walletAddress: WALLET_A,
      model: "imagen-4.0-generate-001",
      maxCalls: 1
    }),
    reserveGeminiCallBudget({
      chainId: BASE_MAINNET_CHAIN_ID,
      jobId: "job-1",
      walletAddress: WALLET_A,
      model: "imagen-4.0-generate-001",
      maxCalls: 1
    })
  ]);
  assert.equal([b1, b2].filter((b) => b.allowed).length, 1);
  assert.equal([b1, b2].filter((b) => !b.allowed).length, 1);
  assert.equal((await sqlAll("SELECT * FROM mixtape_cover_provider_calls")).length, 1);
});

test("libSQL atomic pilot quote capacity reservation allows only one payable quote", async () => {
  const [qr1, qr2] = await Promise.all([
    reserveAndCreateCoverQuote({
      creatorId: 1,
      walletAddress: WALLET_A,
      chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN,
      treasuryAddress: TREASURY,
      amountWei: "1000",
      startBlock: 100,
      createdAtSec: 1000,
      expiresAtSec: 1300,
      maxPaidJobs: 1,
      maxGeminiCalls: 4,
      confirmationGraceSec: 900,
      submittedConfirmationGraceSec: 3600,
      nowSec: 1000
    }),
    reserveAndCreateCoverQuote({
      creatorId: 2,
      walletAddress: WALLET_B,
      chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN,
      treasuryAddress: TREASURY,
      amountWei: "1000",
      startBlock: 100,
      createdAtSec: 1000,
      expiresAtSec: 1300,
      maxPaidJobs: 1,
      maxGeminiCalls: 4,
      confirmationGraceSec: 900,
      submittedConfirmationGraceSec: 3600,
      nowSec: 1000
    })
  ]);

  assert.equal([qr1, qr2].filter((r) => r.outcome === "created").length, 1);
  assert.equal(
    [qr1, qr2].filter((r) => r.outcome === "blocked" && r.code === "PILOT_QUOTE_RESERVED").length,
    1
  );
  assert.equal((await sqlAll("SELECT * FROM mixtape_cover_quotes")).length, 1);

  // Even far past quote expiry, reservation stays locked until reconciled/manually cleared.
  const expiredRetry = await reserveAndCreateCoverQuote({
    creatorId: 2,
    walletAddress: WALLET_B,
    chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN,
    treasuryAddress: TREASURY,
    amountWei: "1000",
    startBlock: 200,
    createdAtSec: 999_999,
    expiresAtSec: 1_000_299,
    maxPaidJobs: 1,
    maxGeminiCalls: 4,
    confirmationGraceSec: 900,
    submittedConfirmationGraceSec: 3600,
    nowSec: 999_999
  });
  assert.equal(expiredRetry.outcome, "blocked");
  if (expiredRetry.outcome === "blocked") {
    assert.equal(expiredRetry.code, "PILOT_QUOTE_RESERVED");
  }

  const winningQuote = qr1.outcome === "created" ? qr1.quote : qr2.outcome === "created" ? qr2.quote : null;
  assert.ok(winningQuote);
  assert.equal(
    await releaseCoverQuoteReservation({
      quoteId: winningQuote.quote_id,
      reason: "reconciled_unpaid_libsql"
    }),
    true
  );

  const afterClear = await reserveAndCreateCoverQuote({
    creatorId: 2,
    walletAddress: WALLET_B,
    chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN,
    treasuryAddress: TREASURY,
    amountWei: "1000",
    startBlock: 200,
    createdAtSec: 999_999,
    expiresAtSec: 1_000_299,
    maxPaidJobs: 1,
    maxGeminiCalls: 4,
    confirmationGraceSec: 900,
    submittedConfirmationGraceSec: 3600,
    nowSec: 999_999
  });
  assert.equal(afterClear.outcome, "created");
});

test("libSQL/Turso: per-wallet quote reuse, abandoned quote reconciliation, concurrent wallets, over-capacity late recovery, and replay protection", async () => {
  const baseConfig = {
    chainId: BASE_MAINNET_CHAIN_ID,
    minConfirmations: 1,
    confirmationGraceSec: 900,
    submittedConfirmationGraceSec: 3600
  } as ResolvedCoverChainConfig;

  const makeReconcileClient = (opts: {
    latestBlockNumber?: bigint;
    latestTimestamp?: bigint;
    logs?: Array<{
      address: `0x${string}`;
      transactionHash: Hex | null;
      logIndex: number | null;
      blockNumber: bigint | null;
      args?: { from?: `0x${string}`; to?: `0x${string}`; value?: bigint };
    }>;
    logTimestamps?: Record<string, bigint>;
    throwGetLogs?: Error;
    receiptError?: Error;
    receipt?: {
      status: "success" | "reverted";
      blockNumber: bigint;
      blockHash: Hex;
      logs: unknown[];
    };
  }): MinimalReconciliationRpcClient => ({
    getChainId: async () => BASE_MAINNET_CHAIN_ID,
    getBlock: async (args) => {
      if (args?.blockNumber != null) {
        const ts = opts.logTimestamps?.[args.blockNumber.toString()] ?? BigInt(1_100);
        return { number: args.blockNumber, hash: BLOCK_HASH, timestamp: ts };
      }
      return {
        number: opts.latestBlockNumber ?? BigInt(200),
        hash: BLOCK_HASH,
        timestamp: opts.latestTimestamp ?? BigInt(1_500)
      };
    },
    getTransactionReceipt: async () => {
      if (opts.receiptError) throw opts.receiptError;
      if (!opts.receipt) throw new Error("TransactionReceiptNotFoundError: not found");
      return opts.receipt as never;
    },
    getLogs: async () => {
      if (opts.throwGetLogs) throw opts.throwGetLogs;
      return opts.logs ?? [];
    }
  });

  // 1. One active quote reused per verified wallet (sequential + concurrent clicks).
  const [rA1, rA2, rA3] = await Promise.all([
    reserveAndCreateCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300,
      maxPaidJobs: 2, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1050
    }),
    reserveAndCreateCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 101, createdAtSec: 1001, expiresAtSec: 1301,
      maxPaidJobs: 2, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1050
    }),
    reserveAndCreateCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 102, createdAtSec: 1002, expiresAtSec: 1302,
      maxPaidJobs: 2, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1050
    })
  ]);
  assert.equal(rA1.outcome, "created");
  assert.equal(rA2.outcome, "created");
  assert.equal(rA3.outcome, "created");
  if (rA1.outcome !== "created" || rA2.outcome !== "created" || rA3.outcome !== "created") return;
  assert.equal(rA1.quote.quote_id, rA2.quote.quote_id);
  assert.equal(rA1.quote.quote_id, rA3.quote.quote_id);
  assert.equal((await sqlAll("SELECT * FROM mixtape_cover_quotes")).length, 1);

  const reusable = await getActiveReusableCoverQuote({
    walletAddress: WALLET_A,
    chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN,
    treasuryAddress: TREASURY,
    nowSec: 1100
  });
  assert.equal(reusable?.quote_id, rA1.quote.quote_id);

  // 2. Concurrent wallets racing under maxPaidJobs=2 (WALLET_A already holds 1 slot, so only 1 of B/C/D may win).
  const [raceB, raceC, raceD, dupA] = await Promise.all([
    reserveAndCreateCoverQuote({
      creatorId: 2, walletAddress: WALLET_B, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 105, createdAtSec: 1050, expiresAtSec: 1350,
      maxPaidJobs: 2, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1100
    }),
    reserveAndCreateCoverQuote({
      creatorId: 3, walletAddress: WALLET_C, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 105, createdAtSec: 1050, expiresAtSec: 1350,
      maxPaidJobs: 2, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1100
    }),
    reserveAndCreateCoverQuote({
      creatorId: 4, walletAddress: WALLET_D, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 105, createdAtSec: 1050, expiresAtSec: 1350,
      maxPaidJobs: 2, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1100
    }),
    reserveAndCreateCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 105, createdAtSec: 1050, expiresAtSec: 1350,
      maxPaidJobs: 2, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1100
    })
  ]);
  assert.equal(dupA.outcome, "created");
  if (dupA.outcome === "created") {
    assert.equal(dupA.quote.quote_id, rA1.quote.quote_id);
    assert.equal(dupA.reused, true);
  }
  const bcdResults = [raceB, raceC, raceD];
  assert.equal(bcdResults.filter((r) => r.outcome === "created").length, 1);
  assert.equal(
    bcdResults.filter((r) => r.outcome === "blocked" && r.code === "PILOT_QUOTE_RESERVED").length,
    2
  );
  const winningOther =
    raceB.outcome === "created"
      ? raceB.quote
      : raceC.outcome === "created"
        ? raceC.quote
        : raceD.outcome === "created"
          ? raceD.quote
          : null;
  assert.ok(winningOther);

  // 3. Abandoned expired quote reconciliation:
  // 3a. Past 60s but still inside the 15-min (900s) grace window -> still_pending (must NOT release!).
  const bufRes = await reconcileExpiredCoverQuotes({
    config: baseConfig,
    nowSec: 1420,
    onlyWalletAddress: WALLET_A,
    clientOverride: makeReconcileClient({ latestTimestamp: BigInt(1420) })
  });
  assert.equal(bufRes.pending, 1);
  assert.equal(bufRes.released, 0);

  // 3b. RPC failure -> inconclusive (fail-closed, must NOT release).
  const errRes = await reconcileExpiredCoverQuotes({
    config: baseConfig,
    nowSec: 2300,
    onlyWalletAddress: WALLET_A,
    clientOverride: makeReconcileClient({
      latestTimestamp: BigInt(2300),
      throwGetLogs: new Error("RPC timeout")
    })
  });
  assert.equal(errRes.inconclusive, 1);
  assert.equal(errRes.released, 0);

  // 3c. Missing txHash + late payment mined 10 min after expiry (inside 15-min grace) -> recovered, NOT released!
  const foundRes = await reconcileExpiredCoverQuotes({
    config: baseConfig,
    nowSec: 2000,
    onlyWalletAddress: WALLET_A,
    clientOverride: makeReconcileClient({
      latestTimestamp: BigInt(2000),
      logs: [
        {
          address: TOKEN,
          transactionHash: TX_1,
          logIndex: 3,
          blockNumber: BigInt(120),
          args: { from: WALLET_A, to: TREASURY, value: BigInt(1000) }
        }
      ],
      logTimestamps: { "120": BigInt(1900) }
    })
  });
  assert.equal(foundRes.recovered, 1);
  assert.equal(foundRes.released, 0);
  // Verified/discovered paid quotes stay recoverable even days after grace period expires.
  const pendingA = await listPendingSubmittedQuotes(WALLET_A, BASE_MAINNET_CHAIN_ID, 200_000, 3600);
  assert.equal(pendingA.length, 1);
  assert.equal(pendingA[0]!.txHash, TX_1);

  // 3d. Releasing an abandoned unpaid quote AFTER grace window closes frees slot for another wallet.
  const releasedOther = await reconcileExpiredCoverQuotes({
    config: baseConfig,
    nowSec: 2300,
    onlyWalletAddress: winningOther.wallet_address,
    clientOverride: makeReconcileClient({ latestTimestamp: BigInt(2300), logs: [] })
  });
  assert.equal(releasedOther.released, 1);

  // Re-test unit helper: already-claimed receipt is skipped and does NOT block releasing a later abandoned quote.
  const skipCheck = await reconcileExpiredCoverQuoteOnChain({
    config: baseConfig,
    quote: { ...winningOther, submitted_tx_hash: null, submitted_at_sec: null },
    isReceiptAlreadyClaimed: async () => true,
    clientOverride: makeReconcileClient({
      latestTimestamp: BigInt(2300),
      logs: [
        {
          address: TOKEN,
          transactionHash: TX_2,
          logIndex: 0,
          blockNumber: BigInt(130),
          args: { from: winningOther.wallet_address as `0x${string}`, to: TREASURY, value: BigInt(1000) }
        }
      ],
      logTimestamps: { "130": BigInt(1250) }
    })
  });
  assert.equal(skipCheck.outcome, "unpaid_verified");
  if (skipCheck.outcome === "unpaid_verified") {
    assert.equal(skipCheck.reason, FINAL_UNPAID_RELEASE_REASON);
  }

  // 3e. Old abandoned quote 200,000 blocks (~4.6 days, 10x past RECONCILE_MAX_SCAN_BLOCKS) later:
  // binary search bounds log scan strictly to the payment window so it reconciles cleanly instead of stalling.
  const qOldUnpaid = await createCoverQuote({
    creatorId: 2, walletAddress: WALLET_B, chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });
  const scannedRanges: Array<{ from: bigint; to: bigint }> = [];
  const makeMonotonicOldClient = (opts?: {
    paidLog?: { txHash: Hex; logIndex: number; blockNumber: bigint };
  }): MinimalReconciliationRpcClient => ({
    getChainId: async () => BASE_MAINNET_CHAIN_ID,
    getBlock: async (args) => {
      const bn = args?.blockNumber ?? BigInt(200_100);
      return {
        number: bn,
        hash: BLOCK_HASH,
        timestamp: BigInt(1000) + (bn - BigInt(100)) * BigInt(2)
      };
    },
    getTransactionReceipt: async () => {
      throw new Error("TransactionReceiptNotFoundError: not found");
    },
    getLogs: async (args) => {
      scannedRanges.push({ from: args.fromBlock, to: args.toBlock });
      if (!opts?.paidLog) return [];
      const b = opts.paidLog.blockNumber;
      if (b >= args.fromBlock && b <= args.toBlock) {
        return [
          {
            address: TOKEN,
            transactionHash: opts.paidLog.txHash,
            logIndex: opts.paidLog.logIndex,
            blockNumber: b,
            args: { from: WALLET_B, to: TREASURY, value: BigInt(1000) }
          }
        ];
      }
      return [];
    }
  });
  const oldUnpaidCheck = await reconcileExpiredCoverQuoteOnChain({
    config: baseConfig,
    quote: qOldUnpaid,
    clientOverride: makeMonotonicOldClient()
  });
  assert.equal(oldUnpaidCheck.outcome, "unpaid_verified");
  if (oldUnpaidCheck.outcome === "unpaid_verified") {
    assert.equal(oldUnpaidCheck.reason, FINAL_UNPAID_RELEASE_REASON);
  }
  assert.ok(scannedRanges.length >= 1);
  // Max allowed ts = 1300 + 900 = 2200 -> block 700 (startBlock 100 + (2200-1000)/2).
  assert.ok(scannedRanges.every((r) => r.to <= BigInt(700)));

  // Legacy non-final released quote whose payment arrived during its grace window is still recovered 4.6 days later!
  await releaseCoverQuoteReservation({ quoteId: qOldUnpaid.quote_id, reason: "reconciled_unpaid_onchain" });
  const recoveredLegacy = await reconcileExpiredCoverQuotes({
    config: baseConfig,
    nowSec: 401_000,
    onlyWalletAddress: WALLET_B,
    includeNonFinalReleasedForWallet: true,
    clientOverride: makeMonotonicOldClient({
      paidLog: { txHash: TX_4, logIndex: 2, blockNumber: BigInt(400) }
    })
  });
  assert.equal(recoveredLegacy.recovered, 1);
  const pendingOldB = await listPendingSubmittedQuotes(WALLET_B, BASE_MAINNET_CHAIN_ID, 401_000, 3600);
  assert.equal(pendingOldB.length, 1);
  assert.equal(pendingOldB[0]!.txHash, TX_4);
  // Clean up qOldUnpaid's discovered tx so step 4 assertions remain isolated.
  await sqlRun("DELETE FROM mixtape_cover_quotes WHERE quote_id = ?", [qOldUnpaid.quote_id]);

  // 4. Late confirmation recovery EVEN WHEN maxPaidJobs=2 capacity is already reached + replay protection.
  const qFill1 = await createCoverQuote({
    creatorId: 3, walletAddress: WALLET_C, chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 140, createdAtSec: 1500, expiresAtSec: 1800
  });
  const qFill2 = await createCoverQuote({
    creatorId: 4, walletAddress: WALLET_D, chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 140, createdAtSec: 1500, expiresAtSec: 1800
  });
  const fill1 = await claimPaidCoverJob({
    quote: qFill1, txHash: TX_2, logIndex: 0, blockNumber: 150, blockTimeSec: 1520,
    prompt: "Fill 1", title: "F1", maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 2
  });
  const fill2 = await claimPaidCoverJob({
    quote: qFill2, txHash: TX_3, logIndex: 0, blockNumber: 151, blockTimeSec: 1530,
    prompt: "Fill 2", title: "F2", maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 2
  });
  assert.equal(fill1.outcome, "claimed");
  assert.equal(fill2.outcome, "claimed");

  // Even if WALLET_A's reservation was earlier released, recording a late txHash resurfaces it...
  await releaseCoverQuoteReservation({ quoteId: rA1.quote.quote_id, reason: "test_release" });
  await recordQuoteSubmittedTx({
    quoteId: rA1.quote.quote_id,
    walletAddress: WALLET_A,
    txHash: TX_1,
    nowSec: 1600,
    graceSec: 3600
  });
  assert.equal(
    (await listPendingSubmittedQuotes(WALLET_A, BASE_MAINNET_CHAIN_ID, 1600, 3600)).length,
    1
  );

  // ...and allowOverCapacityRecovery=true honors the verified payment despite paidJobsCount === maxPaidJobs!
  const recoveredOverCap = await claimPaidCoverJob({
    quote: rA1.quote, txHash: TX_1, logIndex: 3, blockNumber: 120, blockTimeSec: 1200,
    prompt: "Late paid cover", title: "Late A",
    maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 2, allowOverCapacityRecovery: true
  });
  assert.equal(recoveredOverCap.outcome, "claimed");
  assert.equal((await sqlAll("SELECT * FROM mixtape_cover_jobs WHERE chain_id = ?", [BASE_MAINNET_CHAIN_ID])).length, 3);

  // Replay protection remains unconditional even with allowOverCapacityRecovery=true.
  const qReplay = await createCoverQuote({
    creatorId: 2, walletAddress: WALLET_B, chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
    startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
  });
  const replayRes = await claimPaidCoverJob({
    quote: qReplay, txHash: TX_1, logIndex: 3, blockNumber: 120, blockTimeSec: 1200,
    prompt: "Replay", title: "R",
    maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 2, allowOverCapacityRecovery: true
  });
  assert.equal(replayRes.outcome, "conflict");
  if (replayRes.outcome === "conflict") {
    assert.equal(replayRes.code, "TX_ALREADY_USED");
  }

  await sqlRun(
    `INSERT INTO playlist_ai_orders (id, creator_id, treasury, amount, start_block, expires)
     VALUES ('ord-turso-replay', 2, ?, '1000', 100, 1300)`,
    [TREASURY.toLowerCase()]
  );
  const crossReplay = await claimPlaylistOrderReceipt({
    orderId: "ord-turso-replay",
    chainId: BASE_MAINNET_CHAIN_ID,
    txHash: TX_1,
    logIndex: 3,
    walletAddress: WALLET_A,
    tokenAddress: TOKEN,
    amountWei: "1000",
    blockNumber: 120,
    blockTimeSec: 1200
  });
  assert.equal(crossReplay, false);

  // And TX_4 unused cannot claim without allowOverCapacityRecovery while over cap.
  const blockedNew = await claimPaidCoverJob({
    quote: qReplay, txHash: TX_4, logIndex: 0, blockNumber: 160, blockTimeSec: 1600,
    prompt: "Over cap blocked", title: "B",
    maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 2
  });
  assert.equal(blockedNew.outcome, "conflict");
  if (blockedNew.outcome === "conflict") {
    assert.equal(blockedNew.code, "PILOT_LIMIT_REACHED");
  }
});

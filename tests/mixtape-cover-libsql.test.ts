import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { Hex } from "viem";
import { getLibsqlClient, useLibsql } from "../lib/db";
import { BASE_MAINNET_CHAIN_ID, BASE_SEPOLIA_CHAIN_ID } from "../lib/mixtape-cover/config";
import {
  claimPaidCoverJob,
  createCoverQuote,
  getCoverDraftForWallet,
  listPendingSubmittedQuotes,
  listRecoverableCoverJobs,
  recordQuoteSubmittedTx,
  releaseCoverQuoteReservation,
  reserveAndCreateCoverQuote,
  reserveGeminiCallBudget
} from "../lib/mixtape-cover/db";
import { CoverProviderError } from "../lib/mixtape-cover/gemini";
import { commitCoverJobToGrove } from "../lib/mixtape-cover/grove-commit";
import { executeCoverJobGeneration } from "../lib/mixtape-cover/runner";
import { claimPlaylistOrderReceipt } from "../lib/playlist-checkout";
import { sqlAll, sqlRun } from "../lib/sql-bridge";

const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const TREASURY = "0x2222222222222222222222222222222222222222" as const;
const WALLET_A = "0x3333333333333333333333333333333333333333" as const;
const WALLET_B = "0x4444444444444444444444444444444444444444" as const;
const TX_1 = `0x${"a".repeat(64)}` as Hex;
const TX_2 = `0x${"b".repeat(64)}` as Hex;
const TX_3 = `0x${"c".repeat(64)}` as Hex;

let tempDir = "";

before(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "mixtape-cover-libsql-"));
  process.env.TURSO_DATABASE_URL = `file:${path.join(tempDir, "turso.db")}`;
  process.env.TURSO_AUTH_TOKEN = "local-libsql-test-token";
  assert.equal(useLibsql(), true, "test must exercise the real @libsql/client path");

  await sqlRun(
    "INSERT OR IGNORE INTO creators (id, wallet_address) VALUES (1, ?), (2, ?)",
    [WALLET_A.toLowerCase(), WALLET_B.toLowerCase()]
  );
  // Match remote Turso's WAL journal mode when exercising local @libsql/client file: URLs.
  await getLibsqlClient().execute("PRAGMA journal_mode = WAL");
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

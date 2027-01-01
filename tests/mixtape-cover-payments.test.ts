import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, erc20Abi, type Hex, type TransactionReceipt } from "viem";
import { getSqliteDatabase } from "../lib/db";
import {
  BASE_MAINNET_CHAIN_ID,
  BASE_SEPOLIA_CHAIN_ID,
  CoverConfigError,
  DEFAULT_MAINNET_PRICE_USDC_MICROS,
  assertChainAllowed,
  assertCoverWalletAllowed,
  getPublicCoverConfig,
  isCoverPilotMode,
  isCoverWalletAllowed,
  resolveCoverGroveConfig
} from "../lib/mixtape-cover/config";
import { token as CANONICAL_CRTVAI_MAINNET_TOKEN, usdc as BASE_USDC, vault as METOKENS_VAULT } from "../lib/crtvai";
import { GET as getConfigRoute } from "../app/api/mixtape-cover/config/route";
import { POST as postQuoteRoute } from "../app/api/mixtape-cover/quote/route";
import { POST as postGenerateRoute } from "../app/api/mixtape-cover/generate/route";
import { GET as getRecoverableRoute } from "../app/api/mixtape-cover/recoverable/route";
import {
  CoverPendingPaymentError,
  CoverStorageUnavailableError,
  classifyGenerateResponse,
  isPaymasterSponsorshipPrepareError,
  mergeRecoverablePendingPayment,
  pendingCoverStorageKey,
  readPendingCoverPayment,
  selectMatchingWalletForQuote,
  submitOrResumeSmartWalletCoverPayment,
  writeVerifiedPendingCoverPayment,
  type SmartWalletCallsClient
} from "../lib/mixtape-cover/client-flow";
import { normalizeMixCoverUrl, resolveMixCoverDisplayUrl } from "../lib/mixtape-cover/cover-url";
import {
  FINAL_UNPAID_RELEASE_REASON,
  fetchCoverQuoteChainState,
  fetchLiveDynamicCoverPriceWei,
  findMatchingCoverTransferLog,
  reconcileExpiredCoverQuoteOnChain,
  type MinimalQuoteRpcClient,
  type MinimalReconciliationRpcClient,
  type VerifiableCoverQuote
} from "../lib/mixtape-cover/crtvai-verifier";
import {
  COVER_EMERGENCY_OFF_META_KEY,
  acquireCoverJobLease,
  claimPaidCoverJob,
  completeCoverJobWithDraft,
  createCoverQuote,
  getCoverDraftForWallet,
  getCoverPilotUsage,
  listPendingSubmittedQuotes,
  listRecoverableCoverJobs,
  recordQuoteSubmittedTx,
  releaseCoverQuoteReservation,
  reserveAndCreateCoverQuote,
  setCoverEmergencyOffInDb
} from "../lib/mixtape-cover/db";
import { reconcileExpiredCoverQuotes } from "../lib/mixtape-cover/reconcile";
import {
  CoverProviderError,
  DEFAULT_GEMINI_COVER_MODEL,
  generateCoverImage,
  resolveGeminiCoverModel
} from "../lib/mixtape-cover/gemini";
import { commitCoverJobToGrove } from "../lib/mixtape-cover/grove-commit";
import { executeCoverJobGeneration } from "../lib/mixtape-cover/runner";
import { createMix, updateMix } from "../lib/mixtapes";
import { claimPlaylistOrderReceipt } from "../lib/playlist-checkout";
import { sqlAll, sqlRun } from "../lib/sql-bridge";

const TOKEN = "0x1111111111111111111111111111111111111111" as const;
const TREASURY = "0x2222222222222222222222222222222222222222" as const;
const WALLET_A = "0x3333333333333333333333333333333333333333" as const;
const WALLET_B = "0x4444444444444444444444444444444444444444" as const;
const OTHER_TOKEN = "0x5555555555555555555555555555555555555555" as const;
const BLOCK_HASH = `0x${"b".repeat(64)}` as Hex;
const TX_1 = `0x${"1".repeat(64)}` as Hex;
const TX_2 = `0x${"2".repeat(64)}` as Hex;
const TX_3 = `0x${"3".repeat(64)}` as Hex;
const TX_4 = `0x${"4".repeat(64)}` as Hex;
const TX_5 = `0x${"5".repeat(64)}` as Hex;

const savedEnv = { ...process.env };
delete savedEnv.TURSO_DATABASE_URL;
delete savedEnv.TURSO_AUTH_TOKEN;
delete savedEnv.VERCEL;

afterEach(() => {
  process.env = { ...savedEnv };
});

function makeTransferReceipt(params: {
  token?: string;
  from?: string;
  to?: string;
  value?: bigint;
  blockNumber?: bigint;
  blockHash?: Hex;
  status?: "success" | "reverted";
  logIndex?: number;
}): Pick<TransactionReceipt, "logs" | "status" | "blockNumber" | "blockHash"> {
  const log = {
    address: params.token ?? TOKEN,
    logIndex: params.logIndex ?? 0,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: "Transfer",
      args: {
        from: (params.from ?? WALLET_A) as `0x${string}`,
        to: (params.to ?? TREASURY) as `0x${string}`
      }
    }),
    data: encodeAbiParameters([{ type: "uint256" }], [params.value ?? BigInt(1000)])
  } as unknown as TransactionReceipt["logs"][number];

  return {
    status: params.status ?? "success",
    blockNumber: params.blockNumber ?? BigInt(101),
    blockHash: params.blockHash ?? BLOCK_HASH,
    logs: [log]
  };
}

let sharedTempDir = "";
const initialCwd = process.cwd();

before(async () => {
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  delete process.env.VERCEL;
  sharedTempDir = await mkdtemp(path.join(tmpdir(), "mixtape-cover-"));
  process.chdir(sharedTempDir);
  await sqlRun(
    "INSERT OR IGNORE INTO creators (id, wallet_address) VALUES (1, ?), (2, ?)",
    [WALLET_A.toLowerCase(), WALLET_B.toLowerCase()]
  );
});

after(async () => {
  getSqliteDatabase().close();
  process.chdir(initialCwd);
  if (sharedTempDir) {
    await rm(sharedTempDir, { recursive: true, force: true });
  }
});

async function withIsolatedDb(fn: () => Promise<void>): Promise<void> {
  await sqlRun("DELETE FROM mixtape_cover_provider_calls");
  await sqlRun("DELETE FROM mixtape_cover_drafts");
  await sqlRun("DELETE FROM mixtape_cover_jobs");
  await sqlRun("DELETE FROM mixtape_cover_quotes");
  await sqlRun("DELETE FROM paid_tx_receipts");
  await sqlRun("DELETE FROM playlist_ai_orders");
  await sqlRun("DELETE FROM mix_songs");
  await sqlRun("DELETE FROM mixes");
  await sqlRun("DELETE FROM _schema_meta WHERE key = ?", [COVER_EMERGENCY_OFF_META_KEY]);
  await sqlRun(
    "INSERT OR IGNORE INTO creators (id, wallet_address) VALUES (1, ?), (2, ?)",
    [WALLET_A.toLowerCase(), WALLET_B.toLowerCase()]
  );
  await fn();
}

test("cover generation is default-off, Base Sepolia is enabled when opted in, Mainnet stays hard-disabled, and Grove credentials stay isolated", () => {
  process.env.MIXTAPE_COVER_CRTVAI_SEPOLIA_TOKEN = TOKEN;
  process.env.MIXTAPE_COVER_CRTVAI_SEPOLIA_TREASURY = TREASURY;
  process.env.MIXTAPE_COVER_CRTVAI_SEPOLIA_PRICE_WEI = "1000000000000000000";
  process.env.GEMINI_API_KEY = "test-key";
  delete process.env.MIXTAPE_COVER_ENABLED;
  delete process.env.MIXTAPE_COVER_MAINNET_ENABLED;
  delete process.env.MIXTAPE_COVER_SEPOLIA_GROVE_API_URL;
  delete process.env.MIXTAPE_COVER_MAINNET_GROVE_API_URL;
  delete process.env.MIXTAPE_COVER_SEPOLIA_GROVE_AUTH_TOKEN;
  delete process.env.MIXTAPE_COVER_MAINNET_GROVE_AUTH_TOKEN;
  delete process.env.MIXTAPE_COVER_SEPOLIA_GROVE_CHAIN_ID;

  // Default-off kill switch blocks everything before chain checks.
  assert.equal(getPublicCoverConfig().enabled, false);
  assert.throws(
    () => assertChainAllowed(BASE_SEPOLIA_CHAIN_ID),
    (err: unknown) =>
      err instanceof CoverConfigError && err.status === 503 && err.code === "COVER_FEATURE_DISABLED"
  );
  process.env.MIXTAPE_COVER_ENABLED = "false";
  assert.equal(getPublicCoverConfig().enabled, false);

  // Opting in enables Base Sepolia only; Base Mainnet remains hard-disabled.
  process.env.MIXTAPE_COVER_ENABLED = "true";
  const publicCfg = getPublicCoverConfig();
  assert.equal(publicCfg.enabled, true);
  assert.equal(publicCfg.chainId, BASE_SEPOLIA_CHAIN_ID);
  assert.equal(publicCfg.mainnetEnabled, false);

  const sepolia = assertChainAllowed(BASE_SEPOLIA_CHAIN_ID);
  assert.equal(sepolia.chainId, BASE_SEPOLIA_CHAIN_ID);
  assert.equal(sepolia.mainnetEnabled, false);

  assert.throws(
    () => assertChainAllowed(BASE_MAINNET_CHAIN_ID),
    (err: unknown) =>
      err instanceof CoverConfigError && err.status === 403 && err.code === "MAINNET_DISABLED"
  );

  process.env.MIXTAPE_COVER_SEPOLIA_GROVE_AUTH_TOKEN = "shared-secret";
  process.env.MIXTAPE_COVER_MAINNET_GROVE_AUTH_TOKEN = "shared-secret";
  assert.throws(
    () => resolveCoverGroveConfig(BASE_SEPOLIA_CHAIN_ID),
    (err: unknown) =>
      err instanceof CoverConfigError && err.code === "STORAGE_CONFIG_ISOLATION_ERROR"
  );

  process.env.MIXTAPE_COVER_SEPOLIA_GROVE_AUTH_TOKEN = "sepolia-token";
  process.env.MIXTAPE_COVER_MAINNET_GROVE_AUTH_TOKEN = "mainnet-token";
  process.env.MIXTAPE_COVER_SEPOLIA_GROVE_CHAIN_ID = String(BASE_MAINNET_CHAIN_ID);
  assert.throws(
    () => resolveCoverGroveConfig(BASE_SEPOLIA_CHAIN_ID),
    (err: unknown) =>
      err instanceof CoverConfigError && err.code === "STORAGE_CONFIG_ISOLATION_ERROR"
  );

  const coverLibDir = path.join(initialCwd, "lib", "mixtape-cover");
  for (const file of fs.readdirSync(coverLibDir)) {
    const content = fs.readFileSync(path.join(coverLibDir, file), "utf8");
    assert.equal(content.includes("PINATA_JWT"), false, `${file} must not reference PINATA_JWT`);
    assert.equal(
      content.includes("uploads.pinata.cloud"),
      false,
      `${file} must not reference uploads.pinata.cloud`
    );
  }
});

test("CRTVAI verifier enforces exact match, rejects old transfers, and allows late confirmations", () => {
  const quote: VerifiableCoverQuote = {
    quote_id: "q-1",
    wallet_address: WALLET_A.toLowerCase(),
    chain_id: BASE_SEPOLIA_CHAIN_ID,
    token_address: TOKEN.toLowerCase(),
    treasury_address: TREASURY.toLowerCase(),
    action: "generate",
    amount_wei: "1000",
    start_block: 100,
    created_at_sec: 1000,
    expires_at_sec: 1300,
    submitted_tx_hash: null,
    submitted_at_sec: null
  };

  const valid = findMatchingCoverTransferLog({
    quote,
    txHash: TX_1,
    receipt: makeTransferReceipt({ value: BigInt(1000), blockNumber: BigInt(105), logIndex: 3 }),
    blockHash: BLOCK_HASH,
    blockTimestampSec: 1100,
    confirmations: 2,
    minConfirmations: 1,
    confirmationGraceSec: 900,
    submittedConfirmationGraceSec: 3600
  });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.logIndex, 3);

  const oldBlock = findMatchingCoverTransferLog({
    quote, txHash: TX_1, receipt: makeTransferReceipt({ blockNumber: BigInt(100) }),
    blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 2, minConfirmations: 1,
    confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600
  });
  assert.equal(oldBlock.ok, false);
  if (!oldBlock.ok) assert.equal(oldBlock.code, "TX_PREDATES_QUOTE");

  const oldTimestamp = findMatchingCoverTransferLog({
    quote, txHash: TX_1, receipt: makeTransferReceipt({ blockNumber: BigInt(105) }),
    blockHash: BLOCK_HASH, blockTimestampSec: 999, confirmations: 2, minConfirmations: 1,
    confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600
  });
  assert.equal(oldTimestamp.ok, false);
  if (!oldTimestamp.ok) assert.equal(oldTimestamp.code, "TX_PREDATES_QUOTE");

  const lateWithinGrace = findMatchingCoverTransferLog({
    quote, txHash: TX_1, receipt: makeTransferReceipt({ blockNumber: BigInt(110) }),
    blockHash: BLOCK_HASH, blockTimestampSec: 1800, confirmations: 1, minConfirmations: 1,
    confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600
  });
  assert.equal(lateWithinGrace.ok, true);

  const tooLateUnregistered = findMatchingCoverTransferLog({
    quote, txHash: TX_1, receipt: makeTransferReceipt({ blockNumber: BigInt(110) }),
    blockHash: BLOCK_HASH, blockTimestampSec: 2500, confirmations: 1, minConfirmations: 1,
    confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600
  });
  assert.equal(tooLateUnregistered.ok, false);
  if (!tooLateUnregistered.ok) assert.equal(tooLateUnregistered.code, "PAYMENT_EXPIRED");

  const lateRegistered = findMatchingCoverTransferLog({
    quote: { ...quote, submitted_tx_hash: TX_1.toLowerCase(), submitted_at_sec: 1290 },
    txHash: TX_1, receipt: makeTransferReceipt({ blockNumber: BigInt(110) }),
    blockHash: BLOCK_HASH, blockTimestampSec: 2500, confirmations: 1, minConfirmations: 1,
    confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600
  });
  assert.equal(lateRegistered.ok, true);

  const rejects: Array<Parameters<typeof findMatchingCoverTransferLog>[0]> = [
    { quote, txHash: TX_1, receipt: makeTransferReceipt({ value: BigInt(999) }), blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 1, minConfirmations: 1, confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600 },
    { quote, txHash: TX_1, receipt: makeTransferReceipt({ value: BigInt(1001) }), blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 1, minConfirmations: 1, confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600 },
    { quote, txHash: TX_1, receipt: makeTransferReceipt({ token: OTHER_TOKEN }), blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 1, minConfirmations: 1, confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600 },
    { quote, txHash: TX_1, receipt: makeTransferReceipt({ from: WALLET_B }), blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 1, minConfirmations: 1, confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600 },
    { quote, txHash: TX_1, receipt: makeTransferReceipt({ to: WALLET_B }), blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 1, minConfirmations: 1, confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600 },
    { quote, txHash: TX_1, receipt: makeTransferReceipt({ status: "reverted" }), blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 1, minConfirmations: 1, confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600 },
    { quote, txHash: TX_1, receipt: makeTransferReceipt({}), blockHash: BLOCK_HASH, blockTimestampSec: 1100, confirmations: 0, minConfirmations: 1, confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600 }
  ];
  for (const args of rejects) {
    assert.equal(findMatchingCoverTransferLog(args).ok, false);
  }
});

test("SQLite concurrent cross-quote and cross-feature replay prevention allows exactly one claim", async () => {
  await withIsolatedDb(async () => {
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

    // Race two cover quotes for the exact same (chainId, txHash, logIndex).
    const [r1, r2] = await Promise.all([
      claimPaidCoverJob({ quote: q1, txHash: TX_1, logIndex: 0, blockNumber: 102, blockTimeSec: 1050, prompt: "A", title: "A", maxRetries: 3, maxUncertainTimeouts: 1 }),
      claimPaidCoverJob({ quote: q2, txHash: TX_1, logIndex: 0, blockNumber: 102, blockTimeSec: 1050, prompt: "B", title: "B", maxRetries: 3, maxUncertainTimeouts: 1 })
    ]);
    assert.equal([r1, r2].filter((r) => r.outcome === "claimed").length, 1);
    assert.equal([r1, r2].filter((r) => r.outcome === "conflict" && r.code === "TX_ALREADY_USED").length, 1);

    // Bidirectional race: mixtape_cover vs playlist_ai for the exact same (chainId, txHash, logIndex).
    const q3 = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
    });
    await sqlRun(
      `INSERT INTO playlist_ai_orders (id, creator_id, treasury, amount, start_block, expires)
       VALUES ('ord-race', 1, ?, '1000', 100, 1300)`,
      [TREASURY.toLowerCase()]
    );

    const [coverRace, playlistRace] = await Promise.all([
      claimPaidCoverJob({ quote: q3, txHash: TX_4, logIndex: 5, blockNumber: 105, blockTimeSec: 1100, prompt: "Cover", title: "C", maxRetries: 3, maxUncertainTimeouts: 1 }),
      claimPlaylistOrderReceipt({
        orderId: "ord-race", chainId: BASE_SEPOLIA_CHAIN_ID, txHash: TX_4, logIndex: 5,
        walletAddress: WALLET_A, tokenAddress: TOKEN, amountWei: "1000",
        blockNumber: 105, blockTimeSec: 1100
      })
    ]);

    const coverWon = coverRace.outcome === "claimed";
    assert.equal(coverWon !== playlistRace, true, "exactly one feature must win the receipt claim");

    const ledgerRows = await sqlAll<{ feature: string }>(
      "SELECT feature FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = 5",
      [BASE_SEPOLIA_CHAIN_ID, TX_4.toLowerCase()]
    );
    assert.equal(ledgerRows.length, 1);
  });
});

test("full Sepolia payment -> refresh -> free retry -> refresh -> idempotent Grove commit (no second charge)", async () => {
  await withIsolatedDb(async () => {
    const q = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
    });
    const submitted = await recordQuoteSubmittedTx({
      quoteId: q.quote_id, walletAddress: WALLET_A, txHash: TX_5, nowSec: 1295
    });
    assert.equal(submitted.recorded, true);
    assert.ok(submitted.quote);

    // Confirm AFTER quote expiry (within extended submitted grace window).
    const verification = findMatchingCoverTransferLog({
      quote: submitted.quote, txHash: TX_5,
      receipt: makeTransferReceipt({ value: BigInt(1000), blockNumber: BigInt(112), logIndex: 2 }),
      blockHash: BLOCK_HASH, blockTimestampSec: 2100,
      confirmations: 2, minConfirmations: 1,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600
    });
    assert.equal(verification.ok, true);
    if (!verification.ok) return;

    const claim = await claimPaidCoverJob({
      quote: submitted.quote, txHash: verification.txHash, logIndex: verification.logIndex,
      blockNumber: verification.blockNumber, blockTimeSec: verification.blockTimestampSec,
      prompt: "Golden hour vinyl sleeve", title: "Sunset Side A",
      maxRetries: 3, maxUncertainTimeouts: 1
    });
    assert.equal(claim.outcome, "claimed");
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

    // First attempt fails with a deterministic provider error (retryable).
    const firstTry = await executeCoverJobGeneration({
      jobId, walletAddress: WALLET_A, config,
      deps: { generateImpl: async () => { throw new CoverProviderError("Temp 503", "PROVIDER_ERROR", false); } }
    });
    assert.equal(firstTry.ok, false);
    assert.equal(firstTry.retryable, true);

    // Simulated refresh #1: job is recoverable for free retry.
    const afterRefresh1 = await listRecoverableCoverJobs(WALLET_A, BASE_SEPOLIA_CHAIN_ID);
    assert.equal(afterRefresh1.length, 1);
    assert.equal(afterRefresh1[0]!.job_id, jobId);
    assert.equal(afterRefresh1[0]!.status, "failed_retryable");

    // Free retry succeeds with ZERO new charge.
    const imgBytes = Buffer.from("sepolia-final-cover-bytes");
    const imgBase64 = imgBytes.toString("base64");
    const secondTry = await executeCoverJobGeneration({
      jobId, walletAddress: WALLET_A, config,
      deps: { generateImpl: async () => ({ base64: imgBase64, mimeType: "image/jpeg" }) }
    });
    assert.equal(secondTry.ok, true);

    // Simulated refresh #2: succeeded-uncommitted job still recovered with exact image bytes.
    const afterRefresh2 = await listRecoverableCoverJobs(WALLET_A, BASE_SEPOLIA_CHAIN_ID);
    assert.equal(afterRefresh2.length, 1);
    assert.equal(afterRefresh2[0]!.status, "succeeded");
    assert.equal(afterRefresh2[0]!.commit_status, "none");
    const recoveredDraft = await getCoverDraftForWallet(jobId, WALLET_A);
    assert.equal(recoveredDraft?.image_base64, imgBase64);

    // Idempotent Grove commit (called twice, uploaded once).
    let uploads = 0;
    const commit1 = await commitCoverJobToGrove({
      jobId, walletAddress: WALLET_A,
      uploaderOverride: async ({ groveConfig }) => {
        assert.equal(groveConfig.environment, "sepolia");
        uploads++;
        return { uri: "lens://sepolia-cover-1", storageKey: "sepolia-cover-1", url: "https://api.grove.storage/sepolia-cover-1" };
      }
    });
    const commit2 = await commitCoverJobToGrove({
      jobId, walletAddress: WALLET_A,
      uploaderOverride: async () => { uploads++; throw new Error("must not upload twice"); }
    });
    assert.equal(uploads, 1);
    assert.equal(commit1.ok && !commit1.result.alreadyCommitted, true);
    assert.equal(commit2.ok && commit2.result.alreadyCommitted, true);

    // Exactly one payment receipt and one job row recorded throughout.
    const receipts = await sqlAll("SELECT * FROM paid_tx_receipts");
    const jobs = await sqlAll("SELECT * FROM mixtape_cover_jobs");
    assert.equal(receipts.length, 1);
    assert.equal(jobs.length, 1);
    assert.equal((await listRecoverableCoverJobs(WALLET_A, BASE_SEPOLIA_CHAIN_ID)).length, 0);
  });
});

test("renewing leases, fencing tokens, and uncertain timeout cap", async () => {
  await withIsolatedDb(async () => {
    const q = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
    });
    const claim = await claimPaidCoverJob({
      quote: q, txHash: TX_1, logIndex: 0, blockNumber: 105, blockTimeSec: 1100,
      prompt: "Midnight Tokyo cassette", title: "Shibuya Tape",
      maxRetries: 3, maxUncertainTimeouts: 1
    });
    assert.equal(claim.outcome, "claimed");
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

    let providerCalls = 0;
    const imgBase64 = Buffer.from("fake-jpeg").toString("base64");
    const [run1, run2] = await Promise.all([
      executeCoverJobGeneration({
        jobId, walletAddress: WALLET_A, config,
        deps: {
          generateImpl: async () => {
            providerCalls++;
            await new Promise((resolve) => setTimeout(resolve, 260));
            return { base64: imgBase64, mimeType: "image/jpeg" };
          }
        }
      }),
      executeCoverJobGeneration({
        jobId, walletAddress: WALLET_A, config,
        deps: { generateImpl: async () => { providerCalls++; return { base64: imgBase64, mimeType: "image/jpeg" }; } }
      })
    ]);
    assert.equal(providerCalls, 1);
    assert.deepEqual([run1.status, run2.status].sort(), [200, 409]);

    // Stale worker fencing.
    const qFence = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 200, createdAtSec: 2000, expiresAtSec: 2300
    });
    const claimFence = await claimPaidCoverJob({
      quote: qFence, txHash: TX_2, logIndex: 0, blockNumber: 205, blockTimeSec: 2050,
      prompt: "Fence test", title: "Fence", maxRetries: 3, maxUncertainTimeouts: 1
    });
    assert.equal(claimFence.outcome, "claimed");
    if (claimFence.outcome !== "claimed") return;
    const w1 = await acquireCoverJobLease({ jobId: claimFence.job.job_id, walletAddress: WALLET_A, leaseOwner: "w1", leaseTtlMs: 100, nowMs: 1000 });
    const w2 = await acquireCoverJobLease({ jobId: claimFence.job.job_id, walletAddress: WALLET_A, leaseOwner: "w2", leaseTtlMs: 1000, nowMs: 1200 });
    assert.equal(w1.acquired && w2.acquired, true);
    if (!w1.acquired || !w2.acquired) return;
    const staleWrite = await completeCoverJobWithDraft({
      jobId: claimFence.job.job_id, fencingToken: w1.job.lease_fencing_token,
      mimeType: "image/jpeg", imageBase64: Buffer.from("stale").toString("base64"),
      sha256: "stale", draftExpiresAt: 9999, nowMs: 1300
    });
    assert.equal(staleWrite.saved, false);
    const freshBytes = Buffer.from("fresh");
    const freshWrite = await completeCoverJobWithDraft({
      jobId: claimFence.job.job_id, fencingToken: w2.job.lease_fencing_token,
      mimeType: "image/jpeg", imageBase64: freshBytes.toString("base64"),
      sha256: createHash("sha256").update(freshBytes).digest("hex"),
      draftExpiresAt: 9999, nowMs: 1350
    });
    assert.equal(freshWrite.saved, true);

    // Uncertain timeout cap.
    const qTimeout = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 300, createdAtSec: 3000, expiresAtSec: 3300
    });
    const claimTimeout = await claimPaidCoverJob({
      quote: qTimeout, txHash: TX_3, logIndex: 0, blockNumber: 305, blockTimeSec: 3050,
      prompt: "Timeout test", title: "Timeout", maxRetries: 3, maxUncertainTimeouts: 1
    });
    assert.equal(claimTimeout.outcome, "claimed");
    if (claimTimeout.outcome !== "claimed") return;
    const timeoutRun = await executeCoverJobGeneration({
      jobId: claimTimeout.job.job_id, walletAddress: WALLET_A, config,
      deps: { generateImpl: async () => { throw new CoverProviderError("Timed out", "PROVIDER_TIMEOUT", true); } }
    });
    assert.equal(timeoutRun.ok, false);
    assert.equal(timeoutRun.retryable, false);
    assert.equal(timeoutRun.job?.status, "failed_exhausted");
    const blockedRetry = await executeCoverJobGeneration({
      jobId: claimTimeout.job.job_id, walletAddress: WALLET_A, config,
      deps: { generateImpl: async () => { throw new Error("Must not call Gemini"); } }
    });
    assert.equal(blockedRetry.ok, false);
    if (!blockedRetry.ok) {
      assert.equal(blockedRetry.code, "PROVIDER_TIMEOUT_CAP");
    }
  });
});

test("mix cover URLs allow only lens:// and approved Lens Grove storage origins", async () => {
  assert.equal(normalizeMixCoverUrl("lens://cover-abc-123"), "lens://cover-abc-123");
  assert.equal(
    normalizeMixCoverUrl("https://api.grove.storage/cover-xyz"),
    "https://api.grove.storage/cover-xyz"
  );
  assert.equal(
    resolveMixCoverDisplayUrl("lens://cover-abc-123"),
    "https://api.grove.storage/cover-abc-123"
  );
  assert.equal(resolveMixCoverDisplayUrl("https://evil.example/cover.png"), null);

  for (const rejected of [
    "https://evil.example/cover.png",
    "http://api.grove.storage/cover.png",
    "https://user:pass@api.grove.storage/cover.png",
    "lens://../etc/passwd",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA"
  ]) {
    assert.throws(() => normalizeMixCoverUrl(rejected), `should reject ${rejected}`);
  }

  await withIsolatedDb(async () => {
    const mix = await createMix({
      title: "Cover Test Mix",
      coverUrl: "lens://cover-abc",
      isPublic: false,
      creatorId: 1
    });
    assert.equal(mix.coverUrl, "lens://cover-abc");

    const updated = await updateMix(mix.id, { coverUrl: "https://api.grove.storage/cover-xyz" });
    assert.equal(updated?.coverUrl, "https://api.grove.storage/cover-xyz");

    await assert.rejects(
      createMix({
        title: "Arbitrary HTTPS Cover Mix",
        coverUrl: "https://evil.example/cover.png",
        isPublic: false,
        creatorId: 1
      })
    );
  });
});

test("payment-flow regressions: exact wallet matching, HTTP 202 classification, and refresh recovery before /generate", async () => {
  // 1. Wrong wallet: never falls back to a different connected wallet.
  assert.equal(
    selectMatchingWalletForQuote([{ address: WALLET_B }], WALLET_A),
    null
  );
  assert.equal(
    selectMatchingWalletForQuote([{ address: WALLET_B }, { address: WALLET_A.toLowerCase() }], WALLET_A)?.address,
    WALLET_A.toLowerCase()
  );

  // 2. HTTP 202 pending confirmation MUST NOT be classified as succeeded or clear pending state.
  const pendingOutcome = classifyGenerateResponse(202, {
    error: "Waiting for confirmations (0/1).",
    code: "PAYMENT_UNCONFIRMED"
  });
  assert.equal(pendingOutcome.kind, "pending_confirmation");
  assert.equal(pendingOutcome.clearPending, false);

  const succeededOutcome = classifyGenerateResponse(200, {
    job: {
      jobId: "j-1", quoteId: "q-1", chainId: BASE_SEPOLIA_CHAIN_ID, action: "generate",
      amountWei: "1000", txHash: TX_1, status: "succeeded", retryCount: 1, maxRetries: 3,
      uncertainTimeoutCount: 0, maxUncertainTimeouts: 1, canRetry: false, commitStatus: "none",
      previewUrl: "/app/api/mixtape-cover/jobs/j-1/preview", groveUri: null, groveUrl: null,
      groveStorageKey: null, prompt: "Synth", title: "Tape", lastErrorCode: null,
      lastErrorMsg: null, updatedAt: 1
    }
  });
  assert.equal(succeededOutcome.kind, "succeeded");
  assert.equal(succeededOutcome.clearPending, true);

  const retryableOutcome = classifyGenerateResponse(502, {
    error: "Upstream 503",
    code: "PROVIDER_ERROR",
    retryable: true,
    job: {
      jobId: "j-1", quoteId: "q-1", chainId: BASE_SEPOLIA_CHAIN_ID, action: "generate",
      amountWei: "1000", txHash: TX_1, status: "failed_retryable", retryCount: 1, maxRetries: 3,
      uncertainTimeoutCount: 0, maxUncertainTimeouts: 1, canRetry: true, commitStatus: "none",
      previewUrl: null, groveUri: null, groveUrl: null, groveStorageKey: null,
      prompt: "Synth", title: "Tape", lastErrorCode: "PROVIDER_ERROR",
      lastErrorMsg: "Upstream 503", updatedAt: 1
    }
  });
  assert.equal(retryableOutcome.kind, "retryable_failure");
  assert.equal(retryableOutcome.clearPending, true);

  const terminalOutcome = classifyGenerateResponse(422, {
    error: "Transfer reverted",
    code: "PAYMENT_TX_FAILED"
  });
  assert.equal(terminalOutcome.kind, "terminal_payment_error");
  assert.equal(terminalOutcome.clearPending, true);

  const transientOutcome = classifyGenerateResponse(503, {
    error: "RPC timeout",
    code: "INTERNAL_ERROR"
  });
  assert.equal(transientOutcome.kind, "transient_error");
  assert.equal(transientOutcome.clearPending, false);

  // 3. Lost payment after refresh before /generate: recovered via server pendingQuotes or localStorage.
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); }
  };

  await withIsolatedDb(async () => {
    const q = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
    });

    const localPending = {
      stage: "tx_submitted" as const,
      quoteId: q.quote_id,
      txHash: TX_5,
      chainId: BASE_SEPOLIA_CHAIN_ID,
      walletAddress: WALLET_A,
      amountWei: "1000",
      prompt: "Neon boom bap collage",
      title: "Tape 99",
      createdAtMs: 1200_000
    };
    writeVerifiedPendingCoverPayment(storage, localPending);
    assert.ok(store.has(pendingCoverStorageKey(WALLET_A)));
    assert.equal(readPendingCoverPayment(storage, WALLET_A)?.txHash, TX_5);

    // Case A: PATCH never reached server — localStorage still recovers the payment.
    const fromLocalOnly = mergeRecoverablePendingPayment({
      localPending: readPendingCoverPayment(storage, WALLET_A),
      serverPendingQuotes: [],
      existingJobs: []
    });
    assert.equal(fromLocalOnly?.quoteId, q.quote_id);
    assert.equal(fromLocalOnly?.txHash, TX_5);

    // Case B: PATCH reached server with prompt/title — recovers even with empty localStorage.
    await recordQuoteSubmittedTx({
      quoteId: q.quote_id,
      walletAddress: WALLET_A,
      txHash: TX_5,
      nowSec: 1250,
      prompt: "Neon boom bap collage",
      title: "Tape 99"
    });
    const pendingQuotes = await listPendingSubmittedQuotes(WALLET_A, BASE_SEPOLIA_CHAIN_ID, 1400, 3600);
    assert.equal(pendingQuotes.length, 1);
    assert.equal(pendingQuotes[0]!.prompt, "Neon boom bap collage");
    assert.equal(pendingQuotes[0]!.title, "Tape 99");

    const fromServerOnly = mergeRecoverablePendingPayment({
      localPending: null,
      serverPendingQuotes: pendingQuotes,
      existingJobs: []
    });
    assert.equal(fromServerOnly?.quoteId, q.quote_id);
    assert.equal(fromServerOnly?.txHash, TX_5);

    // Case C: Once /generate claims the job, pending quote disappears from server & reconciliation clears localStorage.
    const claim = await claimPaidCoverJob({
      quote: q, txHash: TX_5, logIndex: 0, blockNumber: 105, blockTimeSec: 1260,
      prompt: "Neon boom bap collage", title: "Tape 99",
      maxRetries: 3, maxUncertainTimeouts: 1
    });
    assert.equal(claim.outcome, "claimed");
    if (claim.outcome !== "claimed") return;
    assert.equal(
      (await listPendingSubmittedQuotes(WALLET_A, BASE_SEPOLIA_CHAIN_ID, 1400, 3600)).length,
      0
    );
    const afterClaimed = mergeRecoverablePendingPayment({
      localPending: readPendingCoverPayment(storage, WALLET_A),
      serverPendingQuotes: pendingQuotes,
      existingJobs: [
        {
          jobId: claim.job.job_id, quoteId: q.quote_id, chainId: BASE_SEPOLIA_CHAIN_ID,
          action: "generate", amountWei: "1000", txHash: TX_5, status: "paid",
          retryCount: 0, maxRetries: 3, uncertainTimeoutCount: 0, maxUncertainTimeouts: 1,
          canRetry: true, commitStatus: "none", previewUrl: null, groveUri: null,
          groveUrl: null, groveStorageKey: null, prompt: "Neon boom bap collage",
          title: "Tape 99", lastErrorCode: null, lastErrorMsg: null, updatedAt: Date.now()
        }
      ]
    });
    assert.equal(afterClaimed, null);
  });
});

test("pre-hash smart-wallet persistence: verifies storage, blocks duplicate submit, and resumes after tab close post-sendCalls", async () => {
  const CALLS_ID = `0x${"d".repeat(64)}` as Hex;
  const CALL_DATA = "0xa9059cbb" as Hex;
  const makeMemoryStorage = () => {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); }
    };
  };

  await withIsolatedDb(async () => {
    const q = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN, treasuryAddress: TREASURY, amountWei: "1000",
      startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
    });
    const quotePayload = {
      quoteId: q.quote_id,
      walletAddress: WALLET_A,
      chainId: BASE_SEPOLIA_CHAIN_ID,
      tokenAddress: TOKEN,
      treasuryAddress: TREASURY,
      action: "generate" as const,
      amountWei: "1000",
      balanceWei: "5000",
      startBlock: 100,
      createdAtSec: 1000,
      expiresAtSec: 1300
    };

    // 1. Storage write failure / read-back mismatch aborts BEFORE sendCalls is ever invoked.
    let sendCallsCount = 0;
    const baseClient = (overrides: Partial<SmartWalletCallsClient> = {}): SmartWalletCallsClient => ({
      requestAccount: async () => ({ address: WALLET_A }),
      sendCalls: async () => {
        sendCallsCount++;
        return { id: CALLS_ID };
      },
      waitForCallsStatus: async () => ({
        status: "success",
        receipts: [{ transactionHash: TX_5 }]
      }),
      ...overrides
    });

    const throwingStorage = {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => {}
    };
    await assert.rejects(
      submitOrResumeSmartWalletCoverPayment({
        client: baseClient(),
        storage: throwingStorage,
        walletAddress: WALLET_A,
        nowMs: 1100_000,
        quote: quotePayload,
        callData: CALL_DATA,
        prompt: "Pre-hash test",
        title: "Tape"
      }),
      (err: unknown) => err instanceof CoverStorageUnavailableError
    );
    assert.equal(sendCallsCount, 0);

    const silentDropStorage = {
      getItem: () => null,
      setItem: () => { /* silently drops write */ },
      removeItem: () => {}
    };
    await assert.rejects(
      submitOrResumeSmartWalletCoverPayment({
        client: baseClient(),
        storage: silentDropStorage,
        walletAddress: WALLET_A,
        nowMs: 1100_000,
        quote: quotePayload,
        callData: CALL_DATA,
        prompt: "Pre-hash test",
        title: "Tape"
      }),
      (err: unknown) => err instanceof CoverStorageUnavailableError
    );
    assert.equal(sendCallsCount, 0);

    // 2. Definite user rejection clears initiating state; uncertain error preserves it.
    const rejectStorage = makeMemoryStorage();
    await assert.rejects(
      submitOrResumeSmartWalletCoverPayment({
        client: baseClient({
          sendCalls: async () => {
            throw Object.assign(new Error("User rejected the request"), { code: 4001 });
          }
        }),
        storage: rejectStorage,
        walletAddress: WALLET_A,
        nowMs: 1100_000,
        quote: quotePayload,
        callData: CALL_DATA,
        prompt: "Rejected",
        title: "Tape"
      })
    );
    assert.equal(readPendingCoverPayment(rejectStorage, WALLET_A), null);

    const uncertainStorage = makeMemoryStorage();
    await assert.rejects(
      submitOrResumeSmartWalletCoverPayment({
        client: baseClient({
          sendCalls: async () => {
            throw new Error("Network connection dropped");
          }
        }),
        storage: uncertainStorage,
        walletAddress: WALLET_A,
        nowMs: 1100_000,
        quote: quotePayload,
        callData: CALL_DATA,
        prompt: "Uncertain",
        title: "Tape"
      })
    );
    assert.equal(readPendingCoverPayment(uncertainStorage, WALLET_A)?.stage, "initiating");

    // 3. Cross-tab unresolved payment blocks a second submission.
    await assert.rejects(
      submitOrResumeSmartWalletCoverPayment({
        client: baseClient(),
        storage: uncertainStorage,
        walletAddress: WALLET_A,
        nowMs: 1100_000,
        quote: { ...quotePayload, quoteId: "q-second" },
        callData: CALL_DATA,
        prompt: "Second attempt",
        title: "Tape 2"
      }),
      (err: unknown) => err instanceof CoverPendingPaymentError
    );
    assert.equal(sendCallsCount, 0);

    // 4. Tab closed IMMEDIATELY after sendCalls (before txHash returns), then resumed with 0 extra charges.
    const storage = makeMemoryStorage();
    const tab1Result = await submitOrResumeSmartWalletCoverPayment({
      client: baseClient({
        waitForCallsStatus: async () => {
          throw new Error("Tab closed before receipt returned");
        }
      }),
      storage,
      walletAddress: WALLET_A,
      nowMs: 1100_000,
      quote: quotePayload,
      callData: CALL_DATA,
      prompt: "Interrupted smart wallet cover",
      title: "Midnight Tape"
    });
    assert.equal(sendCallsCount, 1);
    assert.equal(tab1Result.outcome, "calls_pending");

    // Verify callsId is durably persisted while txHash is still absent.
    const persistedAfterClose = readPendingCoverPayment(storage, WALLET_A);
    assert.ok(persistedAfterClose);
    assert.equal(persistedAfterClose.stage, "calls_submitted");
    assert.equal(persistedAfterClose.callsId, CALLS_ID);
    assert.equal(persistedAfterClose.txHash, undefined);

    // Reconciling on fresh tab reload preserves the calls_submitted entry.
    const rehydrated = mergeRecoverablePendingPayment({
      localPending: persistedAfterClose,
      serverPendingQuotes: [],
      existingJobs: []
    });
    assert.ok(rehydrated);
    assert.equal(rehydrated.stage, "calls_submitted");
    assert.equal(rehydrated.callsId, CALLS_ID);

    // Attempting a NEW payment while calls_submitted is unresolved must be blocked.
    await assert.rejects(
      submitOrResumeSmartWalletCoverPayment({
        client: baseClient(),
        storage,
        walletAddress: WALLET_A,
        nowMs: 1110_000,
        quote: { ...quotePayload, quoteId: "q-new-charge" },
        callData: CALL_DATA,
        prompt: "Duplicate charge attempt",
        title: "Dup"
      }),
      (err: unknown) => err instanceof CoverPendingPaymentError
    );
    assert.equal(sendCallsCount, 1);

    // Fresh tab resumes via callsId — sendCalls MUST NOT run again.
    const resumed = await submitOrResumeSmartWalletCoverPayment({
      client: baseClient(),
      storage,
      walletAddress: WALLET_A,
      existingPending: rehydrated
    });
    assert.equal(sendCallsCount, 1, "resuming callsId must never trigger a second sendCalls");
    assert.equal(resumed.outcome, "tx_ready");
    if (resumed.outcome !== "tx_ready") return;
    assert.equal(resumed.txHash, TX_5);
    assert.equal(readPendingCoverPayment(storage, WALLET_A)?.stage, "tx_submitted");
    assert.equal(readPendingCoverPayment(storage, WALLET_A)?.txHash, TX_5);

    // Complete server claim -> generate -> idempotent Grove commit with 1 receipt & 1 job.
    const claim = await claimPaidCoverJob({
      quote: q, txHash: resumed.txHash, logIndex: 0, blockNumber: 106, blockTimeSec: 1120,
      prompt: resumed.pending.prompt, title: resumed.pending.title,
      maxRetries: 3, maxUncertainTimeouts: 1
    });
    assert.equal(claim.outcome, "claimed");
    if (claim.outcome !== "claimed") return;
    const gen = await executeCoverJobGeneration({
      jobId: claim.job.job_id,
      walletAddress: WALLET_A,
      config: {
        chainId: BASE_SEPOLIA_CHAIN_ID,
        maxGeminiCalls: null,
        leaseTtlMs: 200,
        leaseRenewIntervalMs: 40,
        geminiTimeoutMs: 2000,
        draftTtlMs: 60_000
      },
      deps: { generateImpl: async () => ({ base64: Buffer.from("resumed-cover").toString("base64"), mimeType: "image/jpeg" }) }
    });
    assert.equal(gen.ok, true);
    let uploads = 0;
    const commit = await commitCoverJobToGrove({
      jobId: claim.job.job_id,
      walletAddress: WALLET_A,
      uploaderOverride: async () => {
        uploads++;
        return { uri: "lens://resumed-cover", storageKey: "resumed-cover", url: "https://api.grove.storage/resumed-cover" };
      }
    });
    assert.equal(commit.ok, true);
    assert.equal(uploads, 1);
    assert.equal((await sqlAll("SELECT * FROM paid_tx_receipts")).length, 1);
    assert.equal((await sqlAll("SELECT * FROM mixtape_cover_jobs")).length, 1);

    // 5. On-chain failure on resume clears pending state so user is not stuck.
    const failStorage = makeMemoryStorage();
    const qFail = { ...quotePayload, quoteId: "q-fail" };
    const failSubmit = await submitOrResumeSmartWalletCoverPayment({
      client: baseClient({
        waitForCallsStatus: async () => ({ status: "failure" })
      }),
      storage: failStorage,
      walletAddress: WALLET_A,
      nowMs: 1100_000,
      quote: qFail,
      callData: CALL_DATA,
      prompt: "Fail test",
      title: "Fail"
    });
    assert.equal(failSubmit.outcome, "failed");
    assert.equal(readPendingCoverPayment(failStorage, WALLET_A), null);
  });
});

test("private mainnet pilot: fail-closed allowlist, canonical CRTVAI token, 1-cover cap, Gemini spend cap, and instant emergency off switch", async () => {
  await withIsolatedDb(async () => {
    process.env.MIXTAPE_COVER_ENABLED = "true";
    process.env.MIXTAPE_COVER_MAINNET_ENABLED = "true";
    process.env.MIXTAPE_COVER_CHAIN_ID = String(BASE_MAINNET_CHAIN_ID);
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TOKEN = CANONICAL_CRTVAI_MAINNET_TOKEN;
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TREASURY = TREASURY;
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_WEI = "1000000000000000000";
    process.env.GEMINI_API_KEY = "test-pilot-key";
    delete process.env.MIXTAPE_COVER_EMERGENCY_OFF;
    delete process.env.MIXTAPE_COVER_PILOT_MODE;
    delete process.env.MIXTAPE_COVER_ALLOWED_WALLETS;
    delete process.env.MIXTAPE_COVER_MAX_PAID_JOBS;
    delete process.env.MIXTAPE_COVER_MAX_GEMINI_CALLS;

    // 1. Base Mainnet defaults to private pilot mode and fails closed without allowlist.
    assert.equal(isCoverPilotMode(BASE_MAINNET_CHAIN_ID), true);
    assert.throws(
      () => assertChainAllowed(BASE_MAINNET_CHAIN_ID),
      (err: unknown) =>
        err instanceof CoverConfigError && err.status === 503 && err.code === "PILOT_CONFIG_INCOMPLETE"
    );

    // 2. Rejects invalid allowlist entries and non-canonical mainnet token addresses.
    process.env.MIXTAPE_COVER_ALLOWED_WALLETS = "not-an-address";
    assert.throws(
      () => assertChainAllowed(BASE_MAINNET_CHAIN_ID),
      (err: unknown) =>
        err instanceof CoverConfigError && err.status === 500 && err.code === "PILOT_CONFIG_INVALID"
    );
    process.env.MIXTAPE_COVER_ALLOWED_WALLETS = WALLET_A;
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TOKEN = OTHER_TOKEN;
    assert.throws(
      () => assertChainAllowed(BASE_MAINNET_CHAIN_ID),
      (err: unknown) =>
        err instanceof CoverConfigError && err.status === 500 && err.code === "INVALID_PAYMENT_CONFIG"
    );

    // 3. Valid mainnet pilot config: canonical token + allowlisted wallet only.
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TOKEN = CANONICAL_CRTVAI_MAINNET_TOKEN;
    const mainnetCfg = assertChainAllowed(BASE_MAINNET_CHAIN_ID);
    assert.equal(mainnetCfg.pilotMode, true);
    assert.equal(mainnetCfg.maxPaidJobs, 1);
    assert.equal(mainnetCfg.maxGeminiCalls, 4);
    assert.equal(isCoverWalletAllowed(WALLET_A, BASE_MAINNET_CHAIN_ID), true);
    assert.equal(isCoverWalletAllowed(WALLET_B, BASE_MAINNET_CHAIN_ID), false);
    assert.throws(
      () => assertCoverWalletAllowed(WALLET_B, BASE_MAINNET_CHAIN_ID),
      (err: unknown) =>
        err instanceof CoverConfigError && err.status === 403 && err.code === "COVER_PILOT_RESTRICTED"
    );

    // Unauthenticated / non-allowlisted GET /config reveals NO token, treasury, or price.
    const hiddenConfigRes = await getConfigRoute(
      new Request("https://mixtape.example/app/api/mixtape-cover/config")
    );
    const hiddenConfig = (await hiddenConfigRes.json()) as {
      enabled: boolean;
      pilotMode?: boolean;
      tokenAddress: string | null;
      treasuryAddress: string | null;
      generatePriceWei: string | null;
    };
    assert.equal(hiddenConfig.enabled, false);
    assert.equal(hiddenConfig.pilotMode, true);
    assert.equal(hiddenConfig.tokenAddress, null);
    assert.equal(hiddenConfig.treasuryAddress, null);
    assert.equal(hiddenConfig.generatePriceWei, null);

    // Allowlisted wallet sees pilot config + remaining budget.
    const allowedCfg = getPublicCoverConfig({
      walletAddress: WALLET_A,
      usage: { paidJobsCount: 0, geminiCallsCount: 0 }
    });
    assert.equal(allowedCfg.enabled, true);
    assert.equal(allowedCfg.mainnetEnabled, true);
    assert.equal(allowedCfg.pilotMode, true);
    assert.equal(allowedCfg.pilotMaxPaidJobs, 1);
    assert.equal(allowedCfg.pilotRemainingPaidJobs, 1);
    assert.equal(allowedCfg.pilotMaxGeminiCalls, 4);

    // 4. Atomic 1-cover cap: two concurrent distinct txs allow exactly 1 winner.
    const q1 = await createCoverQuote({
      creatorId: 1,
      walletAddress: WALLET_A,
      chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
      treasuryAddress: TREASURY,
      amountWei: "1000000000000000000",
      startBlock: 100,
      createdAtSec: 1000,
      expiresAtSec: 1300
    });
    const q2 = await createCoverQuote({
      creatorId: 1,
      walletAddress: WALLET_A,
      chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
      treasuryAddress: TREASURY,
      amountWei: "1000000000000000000",
      startBlock: 100,
      createdAtSec: 1000,
      expiresAtSec: 1300
    });

    const [c1, c2] = await Promise.all([
      claimPaidCoverJob({
        quote: q1,
        txHash: TX_1,
        logIndex: 0,
        blockNumber: 101,
        blockTimeSec: 1010,
        prompt: "Pilot cover A",
        title: "Pilot A",
        maxRetries: 3,
        maxUncertainTimeouts: 1,
        maxPaidJobs: 1
      }),
      claimPaidCoverJob({
        quote: q2,
        txHash: TX_2,
        logIndex: 0,
        blockNumber: 101,
        blockTimeSec: 1010,
        prompt: "Pilot cover B",
        title: "Pilot B",
        maxRetries: 3,
        maxUncertainTimeouts: 1,
        maxPaidJobs: 1
      })
    ]);
    assert.equal([c1, c2].filter((r) => r.outcome === "claimed").length, 1);
    assert.equal(
      [c1, c2].filter((r) => r.outcome === "conflict" && r.code === "PILOT_LIMIT_REACHED").length,
      1
    );
    const winningClaim = c1.outcome === "claimed" ? c1 : c2;
    if (winningClaim.outcome !== "claimed") return;
    const winningQuote = c1.outcome === "claimed" ? q1 : q2;
    const winningTx = c1.outcome === "claimed" ? TX_1 : TX_2;

    // Recovering the ALREADY-PAID job still works even though paidJobsCount === maxPaidJobs.
    const existingRecovery = await claimPaidCoverJob({
      quote: winningQuote,
      txHash: winningTx,
      logIndex: 0,
      blockNumber: 101,
      blockTimeSec: 1010,
      prompt: "Pilot cover recovery",
      title: "Pilot",
      maxRetries: 3,
      maxUncertainTimeouts: 1,
      maxPaidJobs: 1
    });
    assert.equal(existingRecovery.outcome, "existing");

    // 5. Gemini spending limit: cap=2 allows 2 attempts, 3rd stops with GEMINI_SPEND_LIMIT_REACHED without burning retry_count.
    const pilotRunnerCfg = {
      chainId: BASE_MAINNET_CHAIN_ID,
      maxGeminiCalls: 2,
      leaseTtlMs: 200,
      leaseRenewIntervalMs: 40,
      geminiTimeoutMs: 2000,
      draftTtlMs: 60_000
    };
    const r1 = await executeCoverJobGeneration({
      jobId: winningClaim.job.job_id,
      walletAddress: WALLET_A,
      config: pilotRunnerCfg,
      deps: {
        generateImpl: async () => {
          throw new CoverProviderError("Upstream 502", "PROVIDER_ERROR", false);
        }
      }
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.job?.retryCount, 1);

    const r2 = await executeCoverJobGeneration({
      jobId: winningClaim.job.job_id,
      walletAddress: WALLET_A,
      config: pilotRunnerCfg,
      deps: {
        generateImpl: async () => {
          throw new CoverProviderError("Upstream 502", "PROVIDER_ERROR", false);
        }
      }
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.job?.retryCount, 2);

    const r3 = await executeCoverJobGeneration({
      jobId: winningClaim.job.job_id,
      walletAddress: WALLET_A,
      config: pilotRunnerCfg,
      deps: {
        generateImpl: async () => {
          throw new Error("Must NOT invoke Gemini past spend cap");
        }
      }
    });
    assert.equal(r3.ok, false);
    if (!r3.ok) {
      assert.equal(r3.status, 503);
      assert.equal(r3.code, "GEMINI_SPEND_LIMIT_REACHED");
      assert.equal(r3.job?.retryCount, 2, "Budget pause must not penalize retry_count");
    }

    // Raising budget allows free recovery of the same paid cover + single Grove upload.
    const usageBefore = await getCoverPilotUsage(BASE_MAINNET_CHAIN_ID);
    assert.equal(usageBefore.paidJobsCount, 1);
    assert.equal(usageBefore.geminiCallsCount, 2);

    const r4 = await executeCoverJobGeneration({
      jobId: winningClaim.job.job_id,
      walletAddress: WALLET_A,
      config: { ...pilotRunnerCfg, maxGeminiCalls: 3 },
      deps: {
        generateImpl: async () => ({
          base64: Buffer.from("pilot-cover-ok").toString("base64"),
          mimeType: "image/jpeg"
        })
      }
    });
    assert.equal(r4.ok, true);

    // 6. Instant DB emergency off switch blocks all routes and config immediately.
    await setCoverEmergencyOffInDb(true);
    const pausedCfgRes = await getConfigRoute(
      new Request("https://mixtape.example/app/api/mixtape-cover/config")
    );
    assert.equal(((await pausedCfgRes.json()) as { enabled: boolean }).enabled, false);
    for (const [label, res] of [
      [
        "quote",
        await postQuoteRoute(
          new Request("https://mixtape.example/app/api/mixtape-cover/quote", {
            method: "POST",
            body: JSON.stringify({})
          })
        )
      ],
      [
        "generate",
        await postGenerateRoute(
          new Request("https://mixtape.example/app/api/mixtape-cover/generate", {
            method: "POST",
            body: JSON.stringify({})
          })
        )
      ],
      [
        "recoverable",
        await getRecoverableRoute(
          new Request("https://mixtape.example/app/api/mixtape-cover/recoverable")
        )
      ]
    ] as const) {
      assert.equal(res.status, 503, `${label} must return 503 when emergency paused`);
      assert.equal(
        ((await res.json()) as { code?: string }).code,
        "COVER_EMERGENCY_STOPPED",
        `${label} must report COVER_EMERGENCY_STOPPED`
      );
    }

    // Env-level emergency off also overrides MIXTAPE_COVER_ENABLED=true.
    await setCoverEmergencyOffInDb(false);
    process.env.MIXTAPE_COVER_EMERGENCY_OFF = "true";
    assert.equal(getPublicCoverConfig({ walletAddress: WALLET_A }).enabled, false);
    assert.throws(
      () => assertChainAllowed(BASE_MAINNET_CHAIN_ID),
      (err: unknown) =>
        err instanceof CoverConfigError && err.status === 503 && err.code === "COVER_EMERGENCY_STOPPED"
    );
  });
});

test("review fixes: atomic pilot quote capacity reservation and pre-provider lease release without penalty", async () => {
  await withIsolatedDb(async () => {
    // --- P1: Atomic pilot quote reservation ---
    const [qRes1, qRes2] = await Promise.all([
      reserveAndCreateCoverQuote({
        creatorId: 1,
        walletAddress: WALLET_A,
        chainId: BASE_MAINNET_CHAIN_ID,
        tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
        treasuryAddress: TREASURY,
        amountWei: "1000000000000000000",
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
        tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
        treasuryAddress: TREASURY,
        amountWei: "1000000000000000000",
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

    const createdQuotes = [qRes1, qRes2].filter((r) => r.outcome === "created");
    const blockedQuotes = [qRes1, qRes2].filter((r) => r.outcome === "blocked");
    assert.equal(createdQuotes.length, 1, "Exactly one concurrent pilot quote may be reserved");
    assert.equal(blockedQuotes.length, 1);
    if (blockedQuotes[0]?.outcome === "blocked") {
      assert.equal(blockedQuotes[0].status, 409);
      assert.equal(blockedQuotes[0].code, "PILOT_QUOTE_RESERVED");
    }

    // Expired unsubmitted quotes MUST stay reserved until reconciled on-chain or manually cleared.
    const stillReservedAfterExpiry = await reserveAndCreateCoverQuote({
      creatorId: 2,
      walletAddress: WALLET_B,
      chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
      treasuryAddress: TREASURY,
      amountWei: "1000000000000000000",
      startBlock: 130,
      createdAtSec: 999_999,
      expiresAtSec: 1_000_299,
      maxPaidJobs: 1,
      maxGeminiCalls: 4,
      confirmationGraceSec: 900,
      submittedConfirmationGraceSec: 3600,
      nowSec: 999_999
    });
    assert.equal(stillReservedAfterExpiry.outcome, "blocked");
    if (stillReservedAfterExpiry.outcome === "blocked") {
      assert.equal(stillReservedAfterExpiry.status, 409);
      assert.equal(stillReservedAfterExpiry.code, "PILOT_QUOTE_RESERVED");
    }

    // Explicit reconciliation release unlocks the slot for a fresh quote.
    const firstQuote = createdQuotes[0];
    if (firstQuote?.outcome !== "created") return;
    assert.equal(
      await releaseCoverQuoteReservation({
        quoteId: firstQuote.quote.quote_id,
        reason: "reconciled_unpaid_onchain"
      }),
      true
    );

    const afterManualRelease = await reserveAndCreateCoverQuote({
      creatorId: 2,
      walletAddress: WALLET_B,
      chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
      treasuryAddress: TREASURY,
      amountWei: "1000000000000000000",
      startBlock: 130,
      createdAtSec: 2201,
      expiresAtSec: 2501,
      maxPaidJobs: 1,
      maxGeminiCalls: 4,
      confirmationGraceSec: 900,
      submittedConfirmationGraceSec: 3600,
      nowSec: 2201
    });
    assert.equal(afterManualRelease.outcome, "created");
    if (afterManualRelease.outcome !== "created") return;

    // Expired submitted quotes MUST ALSO stay reserved until reconciled or manually cleared.
    await recordQuoteSubmittedTx({
      quoteId: afterManualRelease.quote.quote_id,
      walletAddress: WALLET_B,
      txHash: TX_3,
      nowSec: 2300,
      prompt: "Submitted pilot quote",
      title: "Submitted"
    });
    const whileSubmitted = await reserveAndCreateCoverQuote({
      creatorId: 1,
      walletAddress: WALLET_A,
      chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
      treasuryAddress: TREASURY,
      amountWei: "1000000000000000000",
      startBlock: 200,
      createdAtSec: 999_999,
      expiresAtSec: 1_000_299,
      maxPaidJobs: 1,
      maxGeminiCalls: 4,
      confirmationGraceSec: 900,
      submittedConfirmationGraceSec: 3600,
      nowSec: 999_999
    });
    assert.equal(whileSubmitted.outcome, "blocked");
    if (whileSubmitted.outcome === "blocked") {
      assert.equal(whileSubmitted.status, 409);
      assert.equal(whileSubmitted.code, "PILOT_PAYMENT_PENDING");
    }

    // --- P2: Pre-provider exception releases lease without burning final retry attempt ---
    const jobClaim = await claimPaidCoverJob({
      quote: afterManualRelease.quote,
      txHash: TX_3,
      logIndex: 0,
      blockNumber: 140,
      blockTimeSec: 2310,
      prompt: "Pre-provider throw test",
      title: "Lease test",
      maxRetries: 1,
      maxUncertainTimeouts: 1,
      maxPaidJobs: 1
    });
    assert.equal(jobClaim.outcome, "claimed");
    // Cannot release a reservation once a paid job exists for that quote.
    assert.equal(
      await releaseCoverQuoteReservation({
        quoteId: afterManualRelease.quote.quote_id,
        reason: "should_not_release_paid_job"
      }),
      false
    );
    if (jobClaim.outcome !== "claimed") return;

    const runnerCfg = {
      chainId: BASE_MAINNET_CHAIN_ID,
      maxGeminiCalls: 4,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 10_000,
      geminiTimeoutMs: 2000,
      draftTtlMs: 60_000
    };
    let generateCalled = 0;

    // 1. Emergency-off DB read throws on final allowed attempt (maxRetries=1).
    const emergThrow = await executeCoverJobGeneration({
      jobId: jobClaim.job.job_id,
      walletAddress: WALLET_B,
      config: runnerCfg,
      deps: {
        isEmergencyOffImpl: async () => {
          throw new Error("Transient Turso read failure");
        },
        generateImpl: async () => {
          generateCalled++;
          throw new Error("Must not call provider");
        }
      }
    });
    assert.equal(emergThrow.ok, false);
    if (!emergThrow.ok) {
      assert.equal(emergThrow.status, 503);
      assert.equal(emergThrow.code, "PRE_PROVIDER_ERROR");
      assert.equal(emergThrow.retryable, true);
      assert.equal(emergThrow.job?.status, "failed_retryable");
      assert.equal(emergThrow.job?.retryCount, 0, "Emergency-check throw must not burn retry_count");
      assert.equal(emergThrow.job?.canRetry, true);
    }

    // 2. Gemini budget reservation throws on final allowed attempt.
    const budgetThrow = await executeCoverJobGeneration({
      jobId: jobClaim.job.job_id,
      walletAddress: WALLET_B,
      config: runnerCfg,
      deps: {
        reserveBudgetImpl: async () => {
          throw new Error("Transient Turso write timeout");
        },
        generateImpl: async () => {
          generateCalled++;
          throw new Error("Must not call provider");
        }
      }
    });
    assert.equal(budgetThrow.ok, false);
    if (!budgetThrow.ok) {
      assert.equal(budgetThrow.status, 503);
      assert.equal(budgetThrow.code, "PRE_PROVIDER_ERROR");
      assert.equal(budgetThrow.retryable, true);
      assert.equal(budgetThrow.job?.status, "failed_retryable");
      assert.equal(budgetThrow.job?.retryCount, 0, "Budget-check throw must not burn retry_count");
    }
    assert.equal(generateCalled, 0);

    // 3. Immediate free retry succeeds on the preserved final attempt!
    const recovered = await executeCoverJobGeneration({
      jobId: jobClaim.job.job_id,
      walletAddress: WALLET_B,
      config: runnerCfg,
      deps: {
        generateImpl: async () => {
          generateCalled++;
          return {
            base64: Buffer.from("recovered-after-pre-provider-error").toString("base64"),
            mimeType: "image/jpeg"
          };
        }
      }
    });
    assert.equal(recovered.ok, true);
    assert.equal(generateCalled, 1);
    assert.equal(recovered.job?.status, "succeeded");
    assert.equal(recovered.job?.retryCount, 1);
  });
});

test("smart-wallet falls back to self-funded ETH only on unambiguous pre-signing paymaster rejections", async () => {
  const CALLS_ID = `0x${"f".repeat(64)}` as Hex;
  const CALL_DATA = "0xa9059cbb" as Hex;
  const makeStorage = () => {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); }
    };
  };
  const quotePayload = {
    quoteId: "q-paymaster-fallback",
    walletAddress: WALLET_A,
    chainId: BASE_MAINNET_CHAIN_ID,
    tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`,
    treasuryAddress: TREASURY,
    action: "generate" as const,
    amountWei: "6127243936837653",
    balanceWei: "1000000000000000000",
    startBlock: 100,
    createdAtSec: 1000,
    expiresAtSec: 1300
  };
  const erc20PolicyError = new Error(
    'Invalid parameters were provided to the RPC method. Request body: {"method":"wallet_prepareCalls"} Details: Sponsorship failed: Policy 1a0d6599-35dc-421c-9714-e9c75355bdc3 is of type ERC20, but erc20 capability is missing.'
  );
  assert.equal(isPaymasterSponsorshipPrepareError(erc20PolicyError), true);
  assert.equal(isPaymasterSponsorshipPrepareError(new Error("Failed to fetch")), false);

  // 1. ERC20 policy rejection triggers exactly 1 self-funded fallback call (with NO capabilities).
  let fallbackCreated = 0;
  let fallbackCapabilities: unknown = "unset";
  let fallbackWaited = 0;
  const fallbackClient: SmartWalletCallsClient = {
    requestAccount: async () => ({ address: WALLET_A }),
    sendCalls: async (args) => {
      fallbackCapabilities = args.capabilities;
      return { id: CALLS_ID };
    },
    waitForCallsStatus: async () => {
      fallbackWaited++;
      return { status: "success", receipts: [{ transactionHash: TX_5 }] };
    }
  };
  const primaryClient: SmartWalletCallsClient = {
    requestAccount: async () => ({ address: WALLET_A }),
    sendCalls: async () => {
      throw erc20PolicyError;
    },
    waitForCallsStatus: async () => {
      throw new Error("Must wait on fallback client");
    }
  };

  const storage1 = makeStorage();
  const okResult = await submitOrResumeSmartWalletCoverPayment({
    client: primaryClient,
    createFallbackClient: async () => {
      fallbackCreated++;
      return fallbackClient;
    },
    storage: storage1,
    walletAddress: WALLET_A,
    paymasterPolicyId: "1a0d6599-35dc-421c-9714-e9c75355bdc3",
    nowMs: 1100_000,
    quote: quotePayload,
    callData: CALL_DATA,
    prompt: "Paymaster fallback test",
    title: "Fallback"
  });
  assert.equal(fallbackCreated, 1);
  assert.equal(fallbackCapabilities, undefined, "Fallback must omit paymaster capabilities");
  assert.equal(fallbackWaited, 1);
  assert.equal(okResult.outcome, "tx_ready");
  if (okResult.outcome === "tx_ready") {
    assert.equal(okResult.txHash, TX_5);
  }

  // 2. Ambiguous network error MUST NOT invoke fallback (avoids double-broadcast risk).
  let networkFallbackCreated = 0;
  const storage2 = makeStorage();
  await assert.rejects(
    submitOrResumeSmartWalletCoverPayment({
      client: {
        requestAccount: async () => ({ address: WALLET_A }),
        sendCalls: async () => {
          throw new Error("Failed to fetch");
        },
        waitForCallsStatus: async () => ({ status: "pending" })
      },
      createFallbackClient: async () => {
        networkFallbackCreated++;
        return fallbackClient;
      },
      storage: storage2,
      walletAddress: WALLET_A,
      paymasterPolicyId: "1a0d6599-35dc-421c-9714-e9c75355bdc3",
      nowMs: 1100_000,
      quote: quotePayload,
      callData: CALL_DATA,
      prompt: "Ambiguous error test",
      title: "Ambiguous"
    }),
    /Failed to fetch/
  );
  assert.equal(networkFallbackCreated, 0);
  assert.equal(readPendingCoverPayment(storage2, WALLET_A)?.stage, "initiating");
});

test("Gemini cover provider defaults to gemini-3.1-flash-lite-image on :generateContent and handles safety/missing-part responses", async () => {
  delete process.env.GEMINI_COVER_MODEL;
  process.env.GEMINI_API_KEY = "test-server-key";

  assert.equal(DEFAULT_GEMINI_COVER_MODEL, "gemini-3.1-flash-lite-image");
  assert.equal(resolveGeminiCoverModel(), "gemini-3.1-flash-lite-image");

  // 1. Sends :generateContent request with x-goog-api-key and decodes inlineData (image/png).
  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> | null = null;
  const pngRes = await generateCoverImage("90s boom bap street collage", {
    fetchImpl: async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  { text: "Generated cover" },
                  { inlineData: { mimeType: "image/png", data: "cG5nLWJ5dGVz" } }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
  });
  assert.equal(
    capturedUrl,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite-image:generateContent"
  );
  assert.equal(capturedHeaders["x-goog-api-key"], "test-server-key");
  assert.deepEqual(capturedBody, {
    contents: [{ parts: [{ text: "90s boom bap street collage" }] }],
    generationConfig: {
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: "1:1" }
    }
  });
  assert.deepEqual(pngRes, { base64: "cG5nLWJ5dGVz", mimeType: "image/png" });

  // 2. Decodes snake_case inline_data (image/jpeg).
  const jpegRes = await generateCoverImage("Synthwave sunset grid", {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inline_data: { mime_type: "image/jpeg", data: "anBlZy1ieXRlcw==" } }]
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
  });
  assert.deepEqual(jpegRes, { base64: "anBlZy1ieXRlcw==", mimeType: "image/jpeg" });

  // 3. Throws SAFETY_BLOCKED on promptFeedback.blockReason.
  await assert.rejects(
    generateCoverImage("blocked prompt", {
      fetchImpl: async () =>
        new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }), { status: 200 })
    }),
    (err: unknown) => err instanceof CoverProviderError && err.code === "SAFETY_BLOCKED" && !err.isUncertainTimeout
  );

  // 4. Throws SAFETY_BLOCKED on candidate finishReason === "SAFETY".
  await assert.rejects(
    generateCoverImage("filtered candidate", {
      fetchImpl: async () =>
        new Response(JSON.stringify({ candidates: [{ finishReason: "SAFETY" }] }), { status: 200 })
    }),
    (err: unknown) => err instanceof CoverProviderError && err.code === "SAFETY_BLOCKED" && !err.isUncertainTimeout
  );

  // 5. Throws SAFETY_BLOCKED when no image part is returned.
  await assert.rejects(
    generateCoverImage("text only response", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "Sorry, no image." }] } }] }),
          { status: 200 }
        )
    }),
    (err: unknown) => err instanceof CoverProviderError && err.code === "SAFETY_BLOCKED" && !err.isUncertainTimeout
  );

  // 6. Legacy imagen-* override keeps using :predict.
  process.env.GEMINI_COVER_MODEL = "imagen-4.0-generate-001";
  let imagenUrl = "";
  const imagenRes = await generateCoverImage("legacy model test", {
    fetchImpl: async (input) => {
      imagenUrl = String(input);
      return new Response(
        JSON.stringify({ predictions: [{ bytesBase64Encoded: "aW1hZ2Vu", mimeType: "image/jpeg" }] }),
        { status: 200 }
      );
    }
  });
  assert.equal(
    imagenUrl,
    "https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict"
  );
  assert.deepEqual(imagenRes, { base64: "aW1hZ2Vu", mimeType: "image/jpeg" });
});

test("dynamic USDC-denominated CRTVAI pricing: config resolution, bonding-curve quote checks, and unauth leakage protection", async () => {
  await withIsolatedDb(async () => {
    process.env.MIXTAPE_COVER_ENABLED = "true";
    process.env.MIXTAPE_COVER_MAINNET_ENABLED = "true";
    process.env.MIXTAPE_COVER_CHAIN_ID = String(BASE_MAINNET_CHAIN_ID);
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TOKEN = CANONICAL_CRTVAI_MAINNET_TOKEN;
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TREASURY = TREASURY;
    process.env.MIXTAPE_COVER_ALLOWED_WALLETS = WALLET_A;
    process.env.GEMINI_API_KEY = "test-dynamic-key";
    delete process.env.MIXTAPE_COVER_EMERGENCY_OFF;
    delete process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_USDC_MICROS;
    delete process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_WEI;

    // 1. Default when neither price env var is set -> dynamic_usdc @ 50_000 micro-USDC ($0.05).
    const defaultCfg = assertChainAllowed(BASE_MAINNET_CHAIN_ID);
    assert.equal(defaultCfg.pricingMode, "dynamic_usdc");
    assert.equal(defaultCfg.priceUsdcMicros, DEFAULT_MAINNET_PRICE_USDC_MICROS);
    assert.equal(defaultCfg.generatePriceWei, null);

    // 2. Explicit PRICE_USDC_MICROS overrides static PRICE_WEI.
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_USDC_MICROS = "100000";
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_WEI = "999";
    const overrideCfg = assertChainAllowed(BASE_MAINNET_CHAIN_ID);
    assert.equal(overrideCfg.pricingMode, "dynamic_usdc");
    assert.equal(overrideCfg.priceUsdcMicros, 100_000);
    assert.equal(overrideCfg.generatePriceWei, null);

    // 3. Invalid or oversized PRICE_USDC_MICROS fails closed.
    for (const bad of ["0", "-50", "50.5", "abc", "100000001"]) {
      process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_USDC_MICROS = bad;
      assert.throws(
        () => assertChainAllowed(BASE_MAINNET_CHAIN_ID),
        (err: unknown) =>
          err instanceof CoverConfigError && err.status === 500 && err.code === "INVALID_PAYMENT_CONFIG",
        `should reject bad PRICE_USDC_MICROS=${bad}`
      );
    }

    // 4. Static PRICE_WEI fallback still works when PRICE_USDC_MICROS is unset.
    delete process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_USDC_MICROS;
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_WEI = "6127243936837653";
    const staticCfg = assertChainAllowed(BASE_MAINNET_CHAIN_ID);
    assert.equal(staticCfg.pricingMode, "fixed_wei");
    assert.equal(staticCfg.priceUsdcMicros, null);
    assert.equal(staticCfg.generatePriceWei, BigInt("6127243936837653"));

    // 5. Unauthenticated GET /config hides priceUsdcMicros and generatePriceWei in dynamic mode.
    delete process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_WEI;
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_PRICE_USDC_MICROS = "50000";
    const unauthRes = await getConfigRoute(
      new Request("https://mixtape.example/app/api/mixtape-cover/config")
    );
    const unauthBody = (await unauthRes.json()) as {
      enabled: boolean;
      pilotMode?: boolean;
      priceUsdcMicros: number | null;
      generatePriceWei: string | null;
    };
    assert.equal(unauthBody.enabled, false);
    assert.equal(unauthBody.pilotMode, true);
    assert.equal(unauthBody.priceUsdcMicros, null);
    assert.equal(unauthBody.generatePriceWei, null);

    // 6. fetchCoverQuoteChainState & fetchLiveDynamicCoverPriceWei happy path + error checks.
    const validHub = { active: true, vault: METOKENS_VAULT, asset: BASE_USDC };
    const makeMockClient = (opts: {
      chainId?: number;
      blockTimestamp?: bigint;
      amountWei?: bigint;
      balanceWei?: bigint;
      hub?: { active: boolean; vault: string; asset: string };
    }): MinimalQuoteRpcClient => ({
      getChainId: async () => opts.chainId ?? BASE_MAINNET_CHAIN_ID,
      getBlock: async () => ({
        number: BigInt(25_000_000),
        timestamp: opts.blockTimestamp ?? BigInt(1_700_000_000)
      }),
      readContract: async () => opts.balanceWei ?? BigInt(0),
      multicall: async <T extends readonly unknown[]>(args: {
        allowFailure: false;
        contracts: readonly unknown[];
      }) => {
        if (args.contracts.length === 2) {
          return [opts.amountWei ?? BigInt("6127243936837653"), opts.hub ?? validHub] as unknown as T;
        }
        return [
          opts.amountWei ?? BigInt("6127243936837653"),
          opts.balanceWei ?? BigInt("1000000000000000000"),
          opts.hub ?? validHub
        ] as unknown as T;
      }
    });

    const dynamicCfg = assertChainAllowed(BASE_MAINNET_CHAIN_ID);
    const livePrice = await fetchLiveDynamicCoverPriceWei(dynamicCfg, makeMockClient({}));
    assert.equal(livePrice, BigInt("6127243936837653"));

    const chainState = await fetchCoverQuoteChainState(dynamicCfg, WALLET_A, {
      clientOverride: makeMockClient({}),
      nowSec: 1_700_000_005
    });
    assert.equal(chainState.blockNumber, 25_000_000);
    assert.equal(chainState.blockTimestampSec, 1_700_000_000);
    assert.equal(chainState.amountWei, BigInt("6127243936837653"));
    assert.equal(chainState.balanceWei, BigInt("1000000000000000000"));

    // Allowlisted public config exposes pricingMode, priceUsdcMicros, and live dynamicPriceWei.
    const allowedCfg = getPublicCoverConfig({
      walletAddress: WALLET_A,
      dynamicPriceWei: livePrice
    });
    assert.equal(allowedCfg.enabled, true);
    assert.equal(allowedCfg.pricingMode, "dynamic_usdc");
    assert.equal(allowedCfg.priceUsdcMicros, 50_000);
    assert.equal(allowedCfg.generatePriceWei, "6127243936837653");

    // Stale RPC block rejected.
    await assert.rejects(
      fetchCoverQuoteChainState(dynamicCfg, WALLET_A, {
        clientOverride: makeMockClient({ blockTimestamp: BigInt(1_699_999_900) }),
        nowSec: 1_700_000_000
      }),
      (err: unknown) => (err as { code?: string }).code === "STALE_RPC"
    );

    // Inactive / wrong-vault / wrong-asset hub rejected.
    for (const badHub of [
      { active: false, vault: METOKENS_VAULT, asset: BASE_USDC },
      { active: true, vault: OTHER_TOKEN, asset: BASE_USDC },
      { active: true, vault: METOKENS_VAULT, asset: OTHER_TOKEN }
    ]) {
      await assert.rejects(
        fetchLiveDynamicCoverPriceWei(dynamicCfg, makeMockClient({ hub: badHub })),
        (err: unknown) => (err as { code?: string }).code === "HUB_MISMATCH"
      );
      await assert.rejects(
        fetchCoverQuoteChainState(dynamicCfg, WALLET_A, {
          clientOverride: makeMockClient({ hub: badHub }),
          nowSec: 1_700_000_000
        }),
        (err: unknown) => (err as { code?: string }).code === "HUB_MISMATCH"
      );
    }

    // Zero quote rejected.
    await assert.rejects(
      fetchCoverQuoteChainState(dynamicCfg, WALLET_A, {
        clientOverride: makeMockClient({ amountWei: BigInt(0) }),
        nowSec: 1_700_000_000
      }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_CURVE_QUOTE"
    );
  });
});

test("SQLite: per-wallet quote reuse, on-chain reconciliation (incl. reverted tx), and over-capacity late confirmation recovery", async () => {
  await withIsolatedDb(async () => {
    process.env.MIXTAPE_COVER_ENABLED = "true";
    process.env.MIXTAPE_COVER_MAINNET_ENABLED = "true";
    process.env.MIXTAPE_COVER_CHAIN_ID = String(BASE_MAINNET_CHAIN_ID);
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TOKEN = CANONICAL_CRTVAI_MAINNET_TOKEN;
    process.env.MIXTAPE_COVER_CRTVAI_MAINNET_TREASURY = TREASURY;
    process.env.MIXTAPE_COVER_PILOT_MODE = "false";
    process.env.GEMINI_API_KEY = "test-key";
    delete process.env.MIXTAPE_COVER_ALLOWED_WALLETS;
    delete process.env.MIXTAPE_COVER_EMERGENCY_OFF;
    const cfg = assertChainAllowed(BASE_MAINNET_CHAIN_ID);

    // 1. Repeated requests from WALLET_A reuse the same active quote (1 slot).
    const first = await reserveAndCreateCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`, treasuryAddress: TREASURY,
      amountWei: "1000", startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300,
      maxPaidJobs: 1, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1050
    });
    const second = await reserveAndCreateCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`, treasuryAddress: TREASURY,
      amountWei: "1000", startBlock: 110, createdAtSec: 1100, expiresAtSec: 1400,
      maxPaidJobs: 1, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1100
    });
    assert.equal(first.outcome, "created");
    assert.equal(second.outcome, "created");
    if (first.outcome !== "created" || second.outcome !== "created") return;
    assert.equal(first.quote.quote_id, second.quote.quote_id);
    assert.equal(second.reused, true);
    assert.equal((await sqlAll("SELECT * FROM mixtape_cover_quotes")).length, 1);

    // 2. Reverted submitted tx releases with reconciled_tx_reverted once no other matching logs exist.
    await recordQuoteSubmittedTx({
      quoteId: first.quote.quote_id,
      walletAddress: WALLET_A,
      txHash: TX_1,
      nowSec: 1200,
      graceSec: 3600
    });
    const revertedQuote = {
      ...first.quote,
      submitted_tx_hash: TX_1.toLowerCase(),
      submitted_at_sec: 1200
    };
    const revertedClient: MinimalReconciliationRpcClient = {
      getChainId: async () => BASE_MAINNET_CHAIN_ID,
      getBlock: async (args) => {
        if (args?.blockNumber != null) {
          return { number: args.blockNumber, hash: BLOCK_HASH, timestamp: BigInt(1500) };
        }
        return { number: BigInt(150), hash: BLOCK_HASH, timestamp: BigInt(5100) };
      },
      getTransactionReceipt: async () =>
        ({
          status: "reverted",
          blockNumber: BigInt(120),
          blockHash: BLOCK_HASH,
          logs: []
        }) as unknown as TransactionReceipt,
      getLogs: async () => []
    };
    const revertedCheck = await reconcileExpiredCoverQuoteOnChain({
      config: cfg,
      quote: revertedQuote,
      clientOverride: revertedClient
    });
    assert.equal(revertedCheck.outcome, "unpaid_verified");
    if (revertedCheck.outcome === "unpaid_verified") {
      assert.equal(revertedCheck.reason, "reconciled_tx_reverted");
    }

    const reconcileRun = await reconcileExpiredCoverQuotes({
      config: cfg,
      nowSec: 5100,
      onlyWalletAddress: WALLET_A,
      clientOverride: revertedClient
    });
    assert.equal(reconcileRun.released, 1);

    // 2b. Verify a non-final released unpaid quote gets upgraded to FINAL_UNPAID_RELEASE_REASON and skipped next run.
    const qLegacy = await createCoverQuote({
      creatorId: 1, walletAddress: WALLET_A, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`, treasuryAddress: TREASURY,
      amountWei: "1000", startBlock: 100, createdAtSec: 1000, expiresAtSec: 1300
    });
    await releaseCoverQuoteReservation({ quoteId: qLegacy.quote_id, reason: "reconciled_unpaid_onchain" });
    const oldClient: MinimalReconciliationRpcClient = {
      getChainId: async () => BASE_MAINNET_CHAIN_ID,
      getBlock: async (args) => {
        const bn = args?.blockNumber ?? BigInt(200_100);
        return { number: bn, hash: BLOCK_HASH, timestamp: BigInt(1000) + (bn - BigInt(100)) * BigInt(2) };
      },
      getTransactionReceipt: async () => { throw new Error("TransactionReceiptNotFoundError: not found"); },
      getLogs: async () => []
    };
    const finalizeRun = await reconcileExpiredCoverQuotes({
      config: cfg,
      nowSec: 401_000,
      onlyWalletAddress: WALLET_A,
      includeNonFinalReleasedForWallet: true,
      clientOverride: oldClient
    });
    assert.equal(finalizeRun.checked, 1);
    const finalizedRow = await sqlAll<{ reservation_release_reason: string }>(
      "SELECT reservation_release_reason FROM mixtape_cover_quotes WHERE quote_id = ?",
      [qLegacy.quote_id]
    );
    assert.equal(finalizedRow[0]?.reservation_release_reason, FINAL_UNPAID_RELEASE_REASON);
    const secondFinalizeRun = await reconcileExpiredCoverQuotes({
      config: cfg,
      nowSec: 401_000,
      onlyWalletAddress: WALLET_A,
      includeNonFinalReleasedForWallet: true,
      clientOverride: oldClient
    });
    assert.equal(secondFinalizeRun.checked, 0);

    // 3. After slot is freed, WALLET_B fills maxPaidJobs=1, yet WALLET_A late recovery still succeeds.
    const qB = await reserveAndCreateCoverQuote({
      creatorId: 2, walletAddress: WALLET_B, chainId: BASE_MAINNET_CHAIN_ID,
      tokenAddress: CANONICAL_CRTVAI_MAINNET_TOKEN as `0x${string}`, treasuryAddress: TREASURY,
      amountWei: "1000", startBlock: 150, createdAtSec: 1500, expiresAtSec: 1800,
      maxPaidJobs: 1, maxGeminiCalls: 10,
      confirmationGraceSec: 900, submittedConfirmationGraceSec: 3600, nowSec: 1500
    });
    assert.equal(qB.outcome, "created");
    if (qB.outcome !== "created") return;
    const claimB = await claimPaidCoverJob({
      quote: qB.quote, txHash: TX_2, logIndex: 0, blockNumber: 155, blockTimeSec: 1550,
      prompt: "B cover", title: "B", maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 1
    });
    assert.equal(claimB.outcome, "claimed");

    const lateRecovery = await claimPaidCoverJob({
      quote: first.quote, txHash: TX_3, logIndex: 1, blockNumber: 125, blockTimeSec: 1250,
      prompt: "A late cover", title: "A",
      maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 1, allowOverCapacityRecovery: true
    });
    assert.equal(lateRecovery.outcome, "claimed");

    // Replaying TX_3 even with allowOverCapacityRecovery=true is rejected.
    const replay = await claimPaidCoverJob({
      quote: qB.quote, txHash: TX_3, logIndex: 1, blockNumber: 125, blockTimeSec: 1250,
      prompt: "Replay", title: "R",
      maxRetries: 3, maxUncertainTimeouts: 1, maxPaidJobs: 1, allowOverCapacityRecovery: true
    });
    assert.equal(replay.outcome, "conflict");
  });
});

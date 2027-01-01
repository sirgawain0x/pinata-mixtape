import { randomUUID } from "node:crypto";
import type { Hex } from "viem";
import { dbReady, getLibsqlClient, getSqliteDatabase, useLibsql } from "../db";
import { sqlAll, sqlGet, sqlRun, txGet, txRun, withWriteTransaction } from "../sql-bridge";
import { assertCoverFeatureEnabled, CoverConfigError } from "./config";
import type {
  CoverCommitStatus,
  CoverJobStatus,
  CoverJobSummary,
  PendingSubmittedQuote
} from "./types";

export const COVER_EMERGENCY_OFF_META_KEY = "mixtape_cover_emergency_off";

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

export type CoverQuoteRow = {
  quote_id: string;
  creator_id: number;
  wallet_address: string;
  chain_id: number;
  token_address: string;
  treasury_address: string;
  action: "generate";
  amount_wei: string;
  start_block: number;
  created_at_sec: number;
  expires_at_sec: number;
  submitted_tx_hash: string | null;
  submitted_at_sec: number | null;
  submitted_prompt: string | null;
  submitted_title: string | null;
  reservation_released_at: number | null;
  reservation_release_reason: string | null;
  created_at: number;
};

export type CoverJobRow = {
  job_id: string;
  quote_id: string;
  creator_id: number;
  wallet_address: string;
  chain_id: number;
  token_address: string;
  treasury_address: string;
  action: "generate";
  amount_wei: string;
  tx_hash: string;
  log_index: number;
  prompt: string;
  title: string;
  status: CoverJobStatus;
  retry_count: number;
  max_retries: number;
  uncertain_timeout_count: number;
  max_uncertain_timeouts: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  lease_fencing_token: number;
  last_error_code: string | null;
  last_error_msg: string | null;
  draft_mime_type: string | null;
  draft_sha256: string | null;
  draft_expires_at: number | null;
  commit_status: CoverCommitStatus;
  commit_lease_owner: string | null;
  commit_lease_expires_at: number | null;
  grove_uri: string | null;
  grove_storage_key: string | null;
  grove_url: string | null;
  created_at: number;
  updated_at: number;
};

export type CoverDraftRow = {
  job_id: string;
  chain_id: number;
  wallet_address: string;
  status: CoverJobStatus;
  fencing_token: number;
  mime_type: string;
  sha256: string;
  image_base64: string;
  expires_at: number;
};

export type CoverPilotUsage = {
  paidJobsCount: number;
  pendingSubmittedQuotesCount: number;
  activeUnsubmittedQuotesCount: number;
  geminiCallsCount: number;
};

export type ReserveCoverQuoteResult =
  | { outcome: "created"; quote: CoverQuoteRow; reused?: boolean }
  | {
      outcome: "blocked";
      status: 409 | 503;
      code:
        | "PILOT_LIMIT_REACHED"
        | "PILOT_PAYMENT_PENDING"
        | "PILOT_QUOTE_RESERVED"
        | "GEMINI_SPEND_LIMIT_REACHED";
      message: string;
    };

export type ReserveGeminiBudgetResult =
  | { allowed: true; callId: string; used: number; limit: number | null }
  | { allowed: false; used: number; limit: number };

export async function isCoverEmergencyOffInDb(): Promise<boolean> {
  const row = await sqlGet<{ value: string }>(
    "SELECT value FROM _schema_meta WHERE key = ?",
    [COVER_EMERGENCY_OFF_META_KEY]
  );
  const value = row?.value?.trim().toLowerCase();
  return value === "true" || value === "1";
}

export async function setCoverEmergencyOffInDb(off: boolean): Promise<void> {
  await sqlRun(
    "INSERT OR REPLACE INTO _schema_meta (key, value) VALUES (?, ?)",
    [COVER_EMERGENCY_OFF_META_KEY, off ? "true" : "false"]
  );
}

export async function assertCoverRuntimeEnabled(): Promise<void> {
  assertCoverFeatureEnabled();
  if (await isCoverEmergencyOffInDb()) {
    throw new CoverConfigError(
      "Mixtape cover generation is temporarily paused.",
      503,
      "COVER_EMERGENCY_STOPPED"
    );
  }
}

export async function getCoverPilotUsage(
  chainId: number,
  _nowSec?: number,
  _confirmationGraceSec?: number,
  _submittedConfirmationGraceSec?: number
): Promise<CoverPilotUsage> {
  const [paidRow, pendingRow, unsubmittedRow, callsRow] = await Promise.all([
    sqlGet<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM mixtape_cover_jobs WHERE chain_id = ?",
      [chainId]
    ),
    // Keep expired or uncertain submitted quotes reserved until reconciled on-chain or manually cleared.
    sqlGet<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
         FROM mixtape_cover_quotes q
        WHERE q.chain_id = ?
          AND q.submitted_tx_hash IS NOT NULL
          AND q.reservation_released_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
          )`,
      [chainId]
    ),
    // Keep expired or uncertain unsubmitted quotes reserved until reconciled on-chain or manually cleared.
    sqlGet<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
         FROM mixtape_cover_quotes q
        WHERE q.chain_id = ?
          AND q.submitted_tx_hash IS NULL
          AND q.reservation_released_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
          )`,
      [chainId]
    ),
    sqlGet<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM mixtape_cover_provider_calls WHERE chain_id = ?",
      [chainId]
    )
  ]);

  return {
    paidJobsCount: Number(paidRow?.cnt ?? 0),
    pendingSubmittedQuotesCount: Number(pendingRow?.cnt ?? 0),
    activeUnsubmittedQuotesCount: Number(unsubmittedRow?.cnt ?? 0),
    geminiCallsCount: Number(callsRow?.cnt ?? 0)
  };
}

export async function reserveGeminiCallBudget(params: {
  chainId: number;
  jobId: string;
  walletAddress: string;
  model: string;
  maxCalls: number | null;
  nowMs?: number;
}): Promise<ReserveGeminiBudgetResult> {
  const nowMs = params.nowMs ?? Date.now();
  const callId = randomUUID();
  const wallet = params.walletAddress.toLowerCase();
  const hasCap = typeof params.maxCalls === "number" && params.maxCalls > 0;

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await dbReady();
      if (useLibsql()) {
        const tx = await getLibsqlClient().transaction("write");
        let settled = false;
        try {
          const countRow = await txGet<{ cnt: number }>(
            tx,
            "SELECT COUNT(*) AS cnt FROM mixtape_cover_provider_calls WHERE chain_id = ?",
            [params.chainId]
          );
          const used = Number(countRow?.cnt ?? 0);
          if (hasCap && used >= params.maxCalls!) {
            await tx.rollback();
            settled = true;
            return { allowed: false, used, limit: params.maxCalls! };
          }
          await txRun(
            tx,
            `INSERT INTO mixtape_cover_provider_calls (
              call_id, job_id, chain_id, wallet_address, model, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
            [callId, params.jobId, params.chainId, wallet, params.model, nowMs]
          );
          await tx.commit();
          settled = true;
          return { allowed: true, callId, used: used + 1, limit: params.maxCalls };
        } finally {
          if (!settled) {
            await tx.rollback().catch(() => {});
          }
          tx.close();
        }
      }

      const db = getSqliteDatabase();
      let result: ReserveGeminiBudgetResult | null = null;
      const runTx = db.transaction(() => {
        const countRow = db
          .prepare("SELECT COUNT(*) AS cnt FROM mixtape_cover_provider_calls WHERE chain_id = ?")
          .get(params.chainId) as { cnt: number } | undefined;
        const used = Number(countRow?.cnt ?? 0);
        if (hasCap && used >= params.maxCalls!) {
          result = { allowed: false, used, limit: params.maxCalls! };
          return;
        }
        db.prepare(
          `INSERT INTO mixtape_cover_provider_calls (
            call_id, job_id, chain_id, wallet_address, model, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`
        ).run(callId, params.jobId, params.chainId, wallet, params.model, nowMs);
        result = { allowed: true, callId, used: used + 1, limit: params.maxCalls };
      });
      runTx.immediate();
      if (!result) throw new Error("Transaction completed without budget outcome.");
      return result;
    } catch (error) {
      if (isBusyError(error) && attempt < 5) {
        await sleep(10 + Math.floor(Math.random() * 30));
        continue;
      }
      throw error;
    }
  }

  return {
    allowed: false,
    used: hasCap ? params.maxCalls! : 0,
    limit: hasCap ? params.maxCalls! : 0
  };
}

export async function releaseCoverJobLeaseWithoutPenalty(params: {
  jobId: string;
  fencingToken: number;
  errorCode: string;
  errorMessage: string;
  nowMs?: number;
}): Promise<{ updated: boolean; job?: CoverJobRow }> {
  const nowMs = params.nowMs ?? Date.now();
  const updatedJob = await sqlGet<CoverJobRow>(
    `UPDATE mixtape_cover_jobs
        SET status = 'failed_retryable',
            retry_count = CASE WHEN retry_count > 0 THEN retry_count - 1 ELSE 0 END,
            lease_owner = NULL,
            lease_expires_at = NULL,
            last_error_code = ?,
            last_error_msg = ?,
            updated_at = ?
      WHERE job_id = ?
        AND status = 'running'
        AND lease_fencing_token = ?
      RETURNING *`,
    [
      params.errorCode.slice(0, 64),
      params.errorMessage.slice(0, 280),
      nowMs,
      params.jobId,
      params.fencingToken
    ]
  );
  return { updated: Boolean(updatedJob), job: updatedJob };
}

export function toCoverJobSummary(row: CoverJobRow, nowMs = Date.now()): CoverJobSummary {
  const leaseExpired =
    row.status === "running" && (row.lease_expires_at === null || row.lease_expires_at <= nowMs);
  const canRetry =
    (row.status === "paid" || row.status === "failed_retryable" || leaseExpired) &&
    row.retry_count < row.max_retries &&
    row.uncertain_timeout_count < row.max_uncertain_timeouts;

  return {
    jobId: row.job_id,
    quoteId: row.quote_id,
    chainId: row.chain_id,
    action: row.action,
    amountWei: row.amount_wei,
    txHash: row.tx_hash.toLowerCase() as Hex,
    status: row.status,
    retryCount: row.retry_count,
    maxRetries: row.max_retries,
    uncertainTimeoutCount: row.uncertain_timeout_count,
    maxUncertainTimeouts: row.max_uncertain_timeouts,
    canRetry,
    commitStatus: row.commit_status,
    previewUrl:
      row.status === "succeeded"
        ? `/app/api/mixtape-cover/jobs/${encodeURIComponent(row.job_id)}/preview`
        : null,
    groveUri: row.grove_uri,
    groveUrl: row.grove_url,
    groveStorageKey: row.grove_storage_key,
    prompt: row.prompt,
    title: row.title,
    lastErrorCode: row.last_error_code,
    lastErrorMsg: row.last_error_msg,
    updatedAt: row.updated_at
  };
}

export async function createCoverQuote(input: {
  creatorId: number;
  walletAddress: string;
  chainId: number;
  tokenAddress: string;
  treasuryAddress: string;
  amountWei: string;
  startBlock: number;
  createdAtSec: number;
  expiresAtSec: number;
  nowMs?: number;
}): Promise<CoverQuoteRow> {
  const quoteId = randomUUID();
  const nowMs = input.nowMs ?? Date.now();
  await sqlRun(
    `INSERT INTO mixtape_cover_quotes (
      quote_id, creator_id, wallet_address, chain_id, token_address, treasury_address,
      action, amount_wei, start_block, created_at_sec, expires_at_sec, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'generate', ?, ?, ?, ?, ?)`,
    [
      quoteId,
      input.creatorId,
      input.walletAddress.toLowerCase(),
      input.chainId,
      input.tokenAddress.toLowerCase(),
      input.treasuryAddress.toLowerCase(),
      input.amountWei,
      input.startBlock,
      input.createdAtSec,
      input.expiresAtSec,
      nowMs
    ]
  );
  const row = await sqlGet<CoverQuoteRow>(
    "SELECT * FROM mixtape_cover_quotes WHERE quote_id = ?",
    [quoteId]
  );
  if (!row) throw new Error("Failed to persist cover quote.");
  return row;
}

/**
 * Atomically checks pilot paid-job / pending-payment / active-quote capacity and
 * Gemini spend budget inside a single write transaction before inserting a payable quote.
 * Guarantees two concurrent sessions/devices cannot both receive payable quotes beyond `maxPaidJobs`.
 */
export async function reserveAndCreateCoverQuote(input: {
  creatorId: number;
  walletAddress: string;
  chainId: number;
  tokenAddress: string;
  treasuryAddress: string;
  amountWei: string;
  startBlock: number;
  createdAtSec: number;
  expiresAtSec: number;
  maxPaidJobs: number | null;
  maxGeminiCalls: number | null;
  confirmationGraceSec: number;
  submittedConfirmationGraceSec: number;
  nowSec?: number;
  nowMs?: number;
}): Promise<ReserveCoverQuoteResult> {
  const quoteId = randomUUID();
  const nowMs = input.nowMs ?? Date.now();
  const nowSec = input.nowSec ?? input.createdAtSec;
  const wallet = input.walletAddress.toLowerCase();
  const token = input.tokenAddress.toLowerCase();
  const treasury = input.treasuryAddress.toLowerCase();
  const checkGemini = typeof input.maxGeminiCalls === "number" && input.maxGeminiCalls > 0;
  const checkPaid = typeof input.maxPaidJobs === "number" && input.maxPaidJobs > 0;

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await dbReady();
      if (useLibsql()) {
        const tx = await getLibsqlClient().transaction("write");
        let settled = false;
        try {
          if (checkGemini) {
            const callsRow = await txGet<{ cnt: number }>(
              tx,
              "SELECT COUNT(*) AS cnt FROM mixtape_cover_provider_calls WHERE chain_id = ?",
              [input.chainId]
            );
            if (Number(callsRow?.cnt ?? 0) >= input.maxGeminiCalls!) {
              await tx.rollback();
              settled = true;
              return {
                outcome: "blocked",
                status: 503,
                code: "GEMINI_SPEND_LIMIT_REACHED",
                message: "Pilot Gemini spending limit reached. New cover payments are paused."
              };
            }
          }

          const walletPending = await txGet<CoverQuoteRow>(
            tx,
            `SELECT q.*
               FROM mixtape_cover_quotes q
              WHERE q.wallet_address = ?
                AND q.chain_id = ?
                AND q.submitted_tx_hash IS NOT NULL
                AND q.reservation_released_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                )
              LIMIT 1`,
            [wallet, input.chainId]
          );
          if (walletPending) {
            await tx.rollback();
            settled = true;
            return {
              outcome: "blocked",
              status: 409,
              code: "PILOT_PAYMENT_PENDING",
              message:
                "You already have a pending cover payment. Finish confirming it at 0 CRTVAI before starting a new quote."
            };
          }

          const walletUnsubmitted = await txGet<CoverQuoteRow>(
            tx,
            `SELECT q.*
               FROM mixtape_cover_quotes q
              WHERE q.wallet_address = ?
                AND q.chain_id = ?
                AND q.token_address = ?
                AND q.treasury_address = ?
                AND q.submitted_tx_hash IS NULL
                AND q.reservation_released_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                )
              ORDER BY q.created_at DESC
              LIMIT 1`,
            [wallet, input.chainId, token, treasury]
          );
          if (walletUnsubmitted) {
            await tx.rollback();
            settled = true;
            if (walletUnsubmitted.expires_at_sec > nowSec) {
              return { outcome: "created", quote: walletUnsubmitted, reused: true };
            }
            return {
              outcome: "blocked",
              status: 409,
              code: "PILOT_QUOTE_RESERVED",
              message:
                "Your previous cover quote is awaiting on-chain reconciliation. Please wait a moment and try again."
            };
          }

          if (checkPaid) {
            const paidRow = await txGet<{ cnt: number }>(
              tx,
              "SELECT COUNT(*) AS cnt FROM mixtape_cover_jobs WHERE chain_id = ?",
              [input.chainId]
            );
            const paidCount = Number(paidRow?.cnt ?? 0);
            if (paidCount >= input.maxPaidJobs!) {
              await tx.rollback();
              settled = true;
              return {
                outcome: "blocked",
                status: 409,
                code: "PILOT_LIMIT_REACHED",
                message:
                  "Pilot limit reached. You can still recover, retry, or save your paid cover free."
              };
            }

            const pendingRow = await txGet<{ cnt: number }>(
              tx,
              `SELECT COUNT(*) AS cnt
                 FROM mixtape_cover_quotes q
                WHERE q.chain_id = ?
                  AND q.submitted_tx_hash IS NOT NULL
                  AND q.reservation_released_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                  )`,
              [input.chainId]
            );
            const pendingSubmittedCount = Number(pendingRow?.cnt ?? 0);
            if (paidCount + pendingSubmittedCount >= input.maxPaidJobs!) {
              await tx.rollback();
              settled = true;
              return {
                outcome: "blocked",
                status: 409,
                code: "PILOT_PAYMENT_PENDING",
                message:
                  "A cover payment is pending or unresolved. It stays reserved until reconciled on-chain or manually cleared."
              };
            }

            const unsubmittedRow = await txGet<{ cnt: number }>(
              tx,
              `SELECT COUNT(*) AS cnt
                 FROM mixtape_cover_quotes q
                WHERE q.chain_id = ?
                  AND q.submitted_tx_hash IS NULL
                  AND q.reservation_released_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                  )`,
              [input.chainId]
            );
            const activeUnsubmittedCount = Number(unsubmittedRow?.cnt ?? 0);
            if (paidCount + pendingSubmittedCount + activeUnsubmittedCount >= input.maxPaidJobs!) {
              await tx.rollback();
              settled = true;
              return {
                outcome: "blocked",
                status: 409,
                code: "PILOT_QUOTE_RESERVED",
                message:
                  "A pilot quote is already reserved. Expired or uncertain quotes stay locked until reconciled on-chain or manually cleared."
              };
            }
          }

          await txRun(
            tx,
            `INSERT INTO mixtape_cover_quotes (
              quote_id, creator_id, wallet_address, chain_id, token_address, treasury_address,
              action, amount_wei, start_block, created_at_sec, expires_at_sec, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'generate', ?, ?, ?, ?, ?)`,
            [
              quoteId,
              input.creatorId,
              wallet,
              input.chainId,
              token,
              treasury,
              input.amountWei,
              input.startBlock,
              input.createdAtSec,
              input.expiresAtSec,
              nowMs
            ]
          );
          const inserted = await txGet<CoverQuoteRow>(
            tx,
            "SELECT * FROM mixtape_cover_quotes WHERE quote_id = ?",
            [quoteId]
          );
          if (!inserted) {
            await tx.rollback();
            settled = true;
            throw new Error("Failed to read reserved cover quote.");
          }
          await tx.commit();
          settled = true;
          return { outcome: "created", quote: inserted, reused: false };
        } finally {
          if (!settled) {
            await tx.rollback().catch(() => {});
          }
          tx.close();
        }
      }

      const db = getSqliteDatabase();
      let result: ReserveCoverQuoteResult | null = null;
      const runTx = db.transaction(() => {
        if (checkGemini) {
          const callsRow = db
            .prepare("SELECT COUNT(*) AS cnt FROM mixtape_cover_provider_calls WHERE chain_id = ?")
            .get(input.chainId) as { cnt: number } | undefined;
          if (Number(callsRow?.cnt ?? 0) >= input.maxGeminiCalls!) {
            result = {
              outcome: "blocked",
              status: 503,
              code: "GEMINI_SPEND_LIMIT_REACHED",
              message: "Pilot Gemini spending limit reached. New cover payments are paused."
            };
            return;
          }
        }

        const walletPending = db
          .prepare(
            `SELECT q.*
               FROM mixtape_cover_quotes q
              WHERE q.wallet_address = ?
                AND q.chain_id = ?
                AND q.submitted_tx_hash IS NOT NULL
                AND q.reservation_released_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                )
              LIMIT 1`
          )
          .get(wallet, input.chainId) as CoverQuoteRow | undefined;
        if (walletPending) {
          result = {
            outcome: "blocked",
            status: 409,
            code: "PILOT_PAYMENT_PENDING",
            message:
              "You already have a pending cover payment. Finish confirming it at 0 CRTVAI before starting a new quote."
          };
          return;
        }

        const walletUnsubmitted = db
          .prepare(
            `SELECT q.*
               FROM mixtape_cover_quotes q
              WHERE q.wallet_address = ?
                AND q.chain_id = ?
                AND q.token_address = ?
                AND q.treasury_address = ?
                AND q.submitted_tx_hash IS NULL
                AND q.reservation_released_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                )
              ORDER BY q.created_at DESC
              LIMIT 1`
          )
          .get(wallet, input.chainId, token, treasury) as CoverQuoteRow | undefined;
        if (walletUnsubmitted) {
          if (walletUnsubmitted.expires_at_sec > nowSec) {
            result = { outcome: "created", quote: walletUnsubmitted, reused: true };
            return;
          }
          result = {
            outcome: "blocked",
            status: 409,
            code: "PILOT_QUOTE_RESERVED",
            message:
              "Your previous cover quote is awaiting on-chain reconciliation. Please wait a moment and try again."
          };
          return;
        }

        if (checkPaid) {
          const paidRow = db
            .prepare("SELECT COUNT(*) AS cnt FROM mixtape_cover_jobs WHERE chain_id = ?")
            .get(input.chainId) as { cnt: number } | undefined;
          const paidCount = Number(paidRow?.cnt ?? 0);
          if (paidCount >= input.maxPaidJobs!) {
            result = {
              outcome: "blocked",
              status: 409,
              code: "PILOT_LIMIT_REACHED",
              message:
                "Pilot limit reached. You can still recover, retry, or save your paid cover free."
            };
            return;
          }

          const pendingRow = db
            .prepare(
              `SELECT COUNT(*) AS cnt
                 FROM mixtape_cover_quotes q
                WHERE q.chain_id = ?
                  AND q.submitted_tx_hash IS NOT NULL
                  AND q.reservation_released_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                  )`
            )
            .get(input.chainId) as { cnt: number } | undefined;
          const pendingSubmittedCount = Number(pendingRow?.cnt ?? 0);
          if (paidCount + pendingSubmittedCount >= input.maxPaidJobs!) {
            result = {
              outcome: "blocked",
              status: 409,
              code: "PILOT_PAYMENT_PENDING",
              message:
                "A cover payment is pending or unresolved. It stays reserved until reconciled on-chain or manually cleared."
            };
            return;
          }

          const unsubmittedRow = db
            .prepare(
              `SELECT COUNT(*) AS cnt
                 FROM mixtape_cover_quotes q
                WHERE q.chain_id = ?
                  AND q.submitted_tx_hash IS NULL
                  AND q.reservation_released_at IS NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
                  )`
            )
            .get(input.chainId) as { cnt: number } | undefined;
          const activeUnsubmittedCount = Number(unsubmittedRow?.cnt ?? 0);
          if (paidCount + pendingSubmittedCount + activeUnsubmittedCount >= input.maxPaidJobs!) {
            result = {
              outcome: "blocked",
              status: 409,
              code: "PILOT_QUOTE_RESERVED",
              message:
                "A pilot quote is already reserved. Expired or uncertain quotes stay locked until reconciled on-chain or manually cleared."
            };
            return;
          }
        }

        db.prepare(
          `INSERT INTO mixtape_cover_quotes (
            quote_id, creator_id, wallet_address, chain_id, token_address, treasury_address,
            action, amount_wei, start_block, created_at_sec, expires_at_sec, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'generate', ?, ?, ?, ?, ?)`
        ).run(
          quoteId,
          input.creatorId,
          wallet,
          input.chainId,
          token,
          treasury,
          input.amountWei,
          input.startBlock,
          input.createdAtSec,
          input.expiresAtSec,
          nowMs
        );
        const inserted = db
          .prepare("SELECT * FROM mixtape_cover_quotes WHERE quote_id = ?")
          .get(quoteId) as CoverQuoteRow | undefined;
        if (!inserted) throw new Error("Failed to read reserved cover quote.");
        result = { outcome: "created", quote: inserted, reused: false };
      });
      runTx.immediate();
      if (!result) throw new Error("Transaction completed without quote reservation outcome.");
      return result;
    } catch (error) {
      if (isBusyError(error) && attempt < 5) {
        await sleep(10 + Math.floor(Math.random() * 30));
        continue;
      }
      throw error;
    }
  }

  return {
    outcome: "blocked",
    status: 409,
    code: "PILOT_QUOTE_RESERVED",
    message: "Concurrent quote reservation conflict. Please retry shortly."
  };
}

export async function getCoverQuoteForWallet(
  quoteId: string,
  walletAddress: string
): Promise<CoverQuoteRow | null> {
  const row = await sqlGet<CoverQuoteRow>(
    "SELECT * FROM mixtape_cover_quotes WHERE quote_id = ? AND wallet_address = ?",
    [quoteId, walletAddress.toLowerCase()]
  );
  return row ?? null;
}

export async function getActiveReusableCoverQuote(params: {
  walletAddress: string;
  chainId: number;
  tokenAddress: string;
  treasuryAddress: string;
  nowSec?: number;
}): Promise<CoverQuoteRow | null> {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const row = await sqlGet<CoverQuoteRow>(
    `SELECT q.*
       FROM mixtape_cover_quotes q
      WHERE q.wallet_address = ?
        AND q.chain_id = ?
        AND q.token_address = ?
        AND q.treasury_address = ?
        AND q.submitted_tx_hash IS NULL
        AND q.reservation_released_at IS NULL
        AND q.expires_at_sec > ?
        AND NOT EXISTS (
          SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
        )
      ORDER BY q.created_at DESC
      LIMIT 1`,
    [
      params.walletAddress.toLowerCase(),
      params.chainId,
      params.tokenAddress.toLowerCase(),
      params.treasuryAddress.toLowerCase(),
      nowSec
    ]
  );
  return row ?? null;
}

export async function listExpiredUnreleasedCoverQuotes(params: {
  chainId: number;
  nowSec: number;
  priorityWalletAddress?: string;
  onlyWalletAddress?: string;
  limit?: number;
}): Promise<CoverQuoteRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(params.limit ?? 5)));
  const onlyWallet = params.onlyWalletAddress?.toLowerCase() ?? null;
  const priorityWallet = params.priorityWalletAddress?.toLowerCase() ?? "";

  if (onlyWallet) {
    return sqlAll<CoverQuoteRow>(
      `SELECT q.*
         FROM mixtape_cover_quotes q
        WHERE q.chain_id = ?
          AND q.wallet_address = ?
          AND q.reservation_released_at IS NULL
          AND q.expires_at_sec <= ?
          AND NOT EXISTS (
            SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
          )
        ORDER BY q.expires_at_sec ASC, q.created_at ASC
        LIMIT ?`,
      [params.chainId, onlyWallet, params.nowSec, limit]
    );
  }

  return sqlAll<CoverQuoteRow>(
    `SELECT q.*
       FROM mixtape_cover_quotes q
      WHERE q.chain_id = ?
        AND q.reservation_released_at IS NULL
        AND q.expires_at_sec <= ?
        AND NOT EXISTS (
          SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
        )
      ORDER BY CASE WHEN q.wallet_address = ? THEN 0 ELSE 1 END,
               q.expires_at_sec ASC,
               q.created_at ASC
      LIMIT ?`,
    [params.chainId, params.nowSec, priorityWallet, limit]
  );
}

export async function isPaymentReceiptAlreadyClaimed(
  chainId: number,
  txHash: string,
  logIndex: number
): Promise<boolean> {
  const normalizedTx = txHash.toLowerCase();
  const legacyOrderTxKey = `${normalizedTx}:${logIndex}`;
  const [ledgerRow, orderRow] = await Promise.all([
    sqlGet<{ feature: string }>(
      "SELECT feature FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = ?",
      [chainId, normalizedTx, logIndex]
    ),
    sqlGet<{ id: string }>(
      "SELECT id FROM playlist_ai_orders WHERE LOWER(tx) = ?",
      [legacyOrderTxKey]
    )
  ]);
  return Boolean(ledgerRow || orderRow);
}

/**
 * Records a user-broadcast txHash (and optional prompt/title) so refreshes and
 * late confirmations stay recoverable without losing the paid transfer.
 * `submitted_at_sec` always records the real receipt time so the verifier's
 * `submitted_at_sec <= expires_at_sec` check stays strictly honest.
 */
export async function recordQuoteSubmittedTx(params: {
  quoteId: string;
  walletAddress: string;
  txHash: string;
  nowSec: number;
  prompt?: string;
  title?: string;
  graceSec?: number;
}): Promise<{ recorded: boolean; quote: CoverQuoteRow | null }> {
  const normalizedHash = params.txHash.toLowerCase();
  const graceSec = params.graceSec ?? 900;
  const trimmedPrompt = params.prompt?.trim() ?? "";
  const trimmedTitle = params.title?.trim() ?? "";
  const result = await sqlRun(
    `UPDATE mixtape_cover_quotes
        SET submitted_tx_hash = ?,
            submitted_at_sec = COALESCE(submitted_at_sec, ?),
            submitted_prompt = COALESCE(NULLIF(?, ''), submitted_prompt),
            submitted_title = COALESCE(NULLIF(?, ''), submitted_title),
            reservation_released_at = NULL,
            reservation_release_reason = NULL
      WHERE quote_id = ?
        AND wallet_address = ?
        AND ? <= (expires_at_sec + ?)
        AND (submitted_tx_hash IS NULL OR submitted_tx_hash = ?)`,
    [
      normalizedHash,
      params.nowSec,
      trimmedPrompt,
      trimmedTitle,
      params.quoteId,
      params.walletAddress.toLowerCase(),
      params.nowSec,
      graceSec,
      normalizedHash
    ]
  );
  const quote = await getCoverQuoteForWallet(params.quoteId, params.walletAddress);
  return { recorded: result.changes === 1, quote };
}

export async function releaseCoverQuoteReservation(params: {
  quoteId: string;
  reason: string;
  nowMs?: number;
}): Promise<boolean> {
  const nowMs = params.nowMs ?? Date.now();
  const reason = params.reason.trim().slice(0, 280) || "reconciled_unpaid";
  const result = await sqlRun(
    `UPDATE mixtape_cover_quotes
        SET reservation_released_at = ?,
            reservation_release_reason = ?
      WHERE quote_id = ?
        AND reservation_released_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = mixtape_cover_quotes.quote_id
        )`,
    [nowMs, reason, params.quoteId]
  );
  return result.changes === 1;
}

export async function listNonFinalReleasedQuotesForWallet(params: {
  walletAddress: string;
  chainId: number;
  finalReason: string;
  limit?: number;
}): Promise<CoverQuoteRow[]> {
  const limit = Math.max(1, Math.min(25, Math.floor(params.limit ?? 5)));
  return sqlAll<CoverQuoteRow>(
    `SELECT q.*
       FROM mixtape_cover_quotes q
      WHERE q.wallet_address = ?
        AND q.chain_id = ?
        AND q.submitted_tx_hash IS NULL
        AND q.reservation_released_at IS NOT NULL
        AND COALESCE(q.reservation_release_reason, '') != ?
        AND NOT EXISTS (
          SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
        )
      ORDER BY q.created_at DESC
      LIMIT ?`,
    [params.walletAddress.toLowerCase(), params.chainId, params.finalReason, limit]
  );
}

export async function markReleasedQuoteReconciledFinal(params: {
  quoteId: string;
  reason: string;
  nowMs?: number;
}): Promise<boolean> {
  const nowMs = params.nowMs ?? Date.now();
  const reason = params.reason.trim().slice(0, 280) || "reconciled_window_closed_unpaid";
  const result = await sqlRun(
    `UPDATE mixtape_cover_quotes
        SET reservation_released_at = COALESCE(reservation_released_at, ?),
            reservation_release_reason = ?
      WHERE quote_id = ?
        AND submitted_tx_hash IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = mixtape_cover_quotes.quote_id
        )`,
    [nowMs, reason, params.quoteId]
  );
  return result.changes === 1;
}

export async function listPendingSubmittedQuotes(
  walletAddress: string,
  chainId: number,
  _nowSec = Math.floor(Date.now() / 1000),
  _graceSec = 3600
): Promise<PendingSubmittedQuote[]> {
  // Verified/submitted paid quotes stay recoverable even after the grace period
  // until claimed into `mixtape_cover_jobs` or explicitly released as unpaid.
  const rows = await sqlAll<CoverQuoteRow>(
    `SELECT q.*
       FROM mixtape_cover_quotes q
      WHERE q.wallet_address = ?
        AND q.chain_id = ?
        AND q.submitted_tx_hash IS NOT NULL
        AND q.reservation_released_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM mixtape_cover_jobs j WHERE j.quote_id = q.quote_id
        )
      ORDER BY q.submitted_at_sec DESC, q.created_at DESC
      LIMIT 5`,
    [walletAddress.toLowerCase(), chainId]
  );

  return rows.map((row) => ({
    quoteId: row.quote_id,
    chainId: row.chain_id,
    walletAddress: row.wallet_address.toLowerCase() as `0x${string}`,
    amountWei: row.amount_wei,
    txHash: row.submitted_tx_hash!.toLowerCase() as `0x${string}`,
    submittedAtSec: row.submitted_at_sec ?? row.created_at_sec,
    expiresAtSec: row.expires_at_sec,
    prompt: row.submitted_prompt ?? "",
    title: row.submitted_title ?? ""
  }));
}

export type ClaimPaidJobResult =
  | { outcome: "claimed" | "existing"; job: CoverJobRow }
  | {
      outcome: "conflict";
      code: "TX_ALREADY_USED" | "QUOTE_ALREADY_CLAIMED" | "PILOT_LIMIT_REACHED";
      message: string;
    };

/**
 * Atomically claims a verified ERC-20 Transfer log across ALL paid features using
 * `paid_tx_receipts` PRIMARY KEY (chain_id, tx_hash, log_index) and checks existing
 * `playlist_ai_orders` receipts to block cross-feature replay.
 */
export async function claimPaidCoverJob(params: {
  quote: CoverQuoteRow;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  blockTimeSec: number;
  prompt: string;
  title: string;
  maxRetries: number;
  maxUncertainTimeouts: number;
  maxPaidJobs?: number | null;
  allowOverCapacityRecovery?: boolean;
  nowMs?: number;
}): Promise<ClaimPaidJobResult> {
  const nowMs = params.nowMs ?? Date.now();
  const normalizedTx = params.txHash.toLowerCase();
  const wallet = params.quote.wallet_address.toLowerCase();
  const legacyOrderTxKey = `${normalizedTx}:${params.logIndex}`;
  const candidateJobId = randomUUID();

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await dbReady();
      if (useLibsql()) {
        const tx = await getLibsqlClient().transaction("write");
        let settled = false;
        try {
          const existingByTx = await txGet<CoverJobRow>(
            tx,
            `SELECT * FROM mixtape_cover_jobs
              WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`,
            [params.quote.chain_id, normalizedTx, params.logIndex]
          );
          if (existingByTx) {
            await tx.rollback();
            settled = true;
            if (
              existingByTx.wallet_address.toLowerCase() === wallet &&
              existingByTx.quote_id === params.quote.quote_id
            ) {
              return { outcome: "existing", job: existingByTx };
            }
            return {
              outcome: "conflict",
              code: "TX_ALREADY_USED",
              message: "This transaction has already been claimed."
            };
          }

          const existingByQuote = await txGet<CoverJobRow>(
            tx,
            "SELECT * FROM mixtape_cover_jobs WHERE quote_id = ?",
            [params.quote.quote_id]
          );
          if (existingByQuote) {
            await tx.rollback();
            settled = true;
            return {
              outcome: "conflict",
              code: "QUOTE_ALREADY_CLAIMED",
              message: "This quote has already been paid with a different transaction."
            };
          }

          const existingLedger = await txGet<{ feature: string }>(
            tx,
            "SELECT feature FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = ?",
            [params.quote.chain_id, normalizedTx, params.logIndex]
          );
          if (existingLedger) {
            await tx.rollback();
            settled = true;
            return {
              outcome: "conflict",
              code: "TX_ALREADY_USED",
              message: "This payment transaction was already used by another Mixtape feature."
            };
          }

          const existingPlaylistOrder = await txGet<{ id: string }>(
            tx,
            "SELECT id FROM playlist_ai_orders WHERE LOWER(tx) = ?",
            [legacyOrderTxKey]
          );
          if (existingPlaylistOrder) {
            await tx.rollback();
            settled = true;
            return {
              outcome: "conflict",
              code: "TX_ALREADY_USED",
              message: "This payment transaction was already used for a playlist AI request."
            };
          }

          if (
            !params.allowOverCapacityRecovery &&
            typeof params.maxPaidJobs === "number" &&
            params.maxPaidJobs > 0
          ) {
            const countRow = await txGet<{ cnt: number }>(
              tx,
              "SELECT COUNT(*) AS cnt FROM mixtape_cover_jobs WHERE chain_id = ?",
              [params.quote.chain_id]
            );
            if (Number(countRow?.cnt ?? 0) >= params.maxPaidJobs) {
              await tx.rollback();
              settled = true;
              return {
                outcome: "conflict",
                code: "PILOT_LIMIT_REACHED",
                message:
                  "Pilot limit reached. Existing paid covers can still be recovered or saved free."
              };
            }
          }

          // Insert into canonical cross-feature ledger first to hold the PK lock.
          await txRun(
            tx,
            `INSERT INTO paid_tx_receipts (
              chain_id, tx_hash, log_index, feature, reference_id,
              wallet_address, token_address, amount_wei, block_number, block_time_sec, claimed_at
            ) VALUES (?, ?, ?, 'mixtape_cover', ?, ?, ?, ?, ?, ?, ?)`,
            [
              params.quote.chain_id,
              normalizedTx,
              params.logIndex,
              candidateJobId,
              wallet,
              params.quote.token_address.toLowerCase(),
              params.quote.amount_wei,
              params.blockNumber,
              params.blockTimeSec,
              nowMs
            ]
          );

          await txRun(
            tx,
            `INSERT INTO mixtape_cover_jobs (
              job_id, quote_id, creator_id, wallet_address, chain_id, token_address, treasury_address,
              action, amount_wei, tx_hash, log_index, prompt, title, status,
              retry_count, max_retries, uncertain_timeout_count, max_uncertain_timeouts,
              lease_fencing_token, commit_status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'generate', ?, ?, ?, ?, ?, 'paid', 0, ?, 0, ?, 0, 'none', ?, ?)`,
            [
              candidateJobId,
              params.quote.quote_id,
              params.quote.creator_id,
              wallet,
              params.quote.chain_id,
              params.quote.token_address.toLowerCase(),
              params.quote.treasury_address.toLowerCase(),
              params.quote.amount_wei,
              normalizedTx,
              params.logIndex,
              params.prompt,
              params.title,
              params.maxRetries,
              params.maxUncertainTimeouts,
              nowMs,
              nowMs
            ]
          );

          const inserted = await txGet<CoverJobRow>(
            tx,
            "SELECT * FROM mixtape_cover_jobs WHERE job_id = ?",
            [candidateJobId]
          );
          if (!inserted) {
            await tx.rollback();
            settled = true;
            throw new Error("Failed to read claimed cover job.");
          }
          await tx.commit();
          settled = true;
          return { outcome: "claimed", job: inserted };
        } finally {
          if (!settled) {
            await tx.rollback().catch(() => {});
          }
          tx.close();
        }
      }

      const db = getSqliteDatabase();
      let outcome: ClaimPaidJobResult | null = null;
      const runTx = db.transaction(() => {
        const existingByTx = db
          .prepare(
            `SELECT * FROM mixtape_cover_jobs
              WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`
          )
          .get(params.quote.chain_id, normalizedTx, params.logIndex) as CoverJobRow | undefined;

        if (existingByTx) {
          if (
            existingByTx.wallet_address.toLowerCase() === wallet &&
            existingByTx.quote_id === params.quote.quote_id
          ) {
            outcome = { outcome: "existing", job: existingByTx };
            return;
          }
          outcome = {
            outcome: "conflict",
            code: "TX_ALREADY_USED",
            message: "This transaction has already been claimed."
          };
          return;
        }

        const existingByQuote = db
          .prepare("SELECT * FROM mixtape_cover_jobs WHERE quote_id = ?")
          .get(params.quote.quote_id) as CoverJobRow | undefined;
        if (existingByQuote) {
          outcome = {
            outcome: "conflict",
            code: "QUOTE_ALREADY_CLAIMED",
            message: "This quote has already been paid with a different transaction."
          };
          return;
        }

        const existingLedger = db
          .prepare(
            "SELECT feature FROM paid_tx_receipts WHERE chain_id = ? AND tx_hash = ? AND log_index = ?"
          )
          .get(params.quote.chain_id, normalizedTx, params.logIndex) as
          | { feature: string }
          | undefined;
        if (existingLedger) {
          outcome = {
            outcome: "conflict",
            code: "TX_ALREADY_USED",
            message: "This payment transaction was already used by another Mixtape feature."
          };
          return;
        }

        const existingPlaylistOrder = db
          .prepare("SELECT id FROM playlist_ai_orders WHERE LOWER(tx) = ?")
          .get(legacyOrderTxKey) as { id: string } | undefined;
        if (existingPlaylistOrder) {
          outcome = {
            outcome: "conflict",
            code: "TX_ALREADY_USED",
            message: "This payment transaction was already used for a playlist AI request."
          };
          return;
        }

        if (
          !params.allowOverCapacityRecovery &&
          typeof params.maxPaidJobs === "number" &&
          params.maxPaidJobs > 0
        ) {
          const countRow = db
            .prepare("SELECT COUNT(*) AS cnt FROM mixtape_cover_jobs WHERE chain_id = ?")
            .get(params.quote.chain_id) as { cnt: number } | undefined;
          if (Number(countRow?.cnt ?? 0) >= params.maxPaidJobs) {
            outcome = {
              outcome: "conflict",
              code: "PILOT_LIMIT_REACHED",
              message:
                "Pilot limit reached. Existing paid covers can still be recovered or saved free."
            };
            return;
          }
        }

        // Insert into canonical cross-feature ledger first to hold the PK lock.
        db.prepare(
          `INSERT INTO paid_tx_receipts (
            chain_id, tx_hash, log_index, feature, reference_id,
            wallet_address, token_address, amount_wei, block_number, block_time_sec, claimed_at
          ) VALUES (?, ?, ?, 'mixtape_cover', ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          params.quote.chain_id,
          normalizedTx,
          params.logIndex,
          candidateJobId,
          wallet,
          params.quote.token_address.toLowerCase(),
          params.quote.amount_wei,
          params.blockNumber,
          params.blockTimeSec,
          nowMs
        );

        db.prepare(
          `INSERT INTO mixtape_cover_jobs (
            job_id, quote_id, creator_id, wallet_address, chain_id, token_address, treasury_address,
            action, amount_wei, tx_hash, log_index, prompt, title, status,
            retry_count, max_retries, uncertain_timeout_count, max_uncertain_timeouts,
            lease_fencing_token, commit_status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'generate', ?, ?, ?, ?, ?, 'paid', 0, ?, 0, ?, 0, 'none', ?, ?)`
        ).run(
          candidateJobId,
          params.quote.quote_id,
          params.quote.creator_id,
          wallet,
          params.quote.chain_id,
          params.quote.token_address.toLowerCase(),
          params.quote.treasury_address.toLowerCase(),
          params.quote.amount_wei,
          normalizedTx,
          params.logIndex,
          params.prompt,
          params.title,
          params.maxRetries,
          params.maxUncertainTimeouts,
          nowMs,
          nowMs
        );

        const inserted = db
          .prepare("SELECT * FROM mixtape_cover_jobs WHERE job_id = ?")
          .get(candidateJobId) as CoverJobRow;
        outcome = { outcome: "claimed", job: inserted };
      });
      runTx.immediate();
      if (!outcome) throw new Error("Transaction completed without claim outcome.");
      return outcome;
    } catch (error) {
      if (isConstraintError(error)) {
        const existingByTx = await sqlGet<CoverJobRow>(
          `SELECT * FROM mixtape_cover_jobs
            WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`,
          [params.quote.chain_id, normalizedTx, params.logIndex]
        );
        if (
          existingByTx &&
          existingByTx.wallet_address.toLowerCase() === wallet &&
          existingByTx.quote_id === params.quote.quote_id
        ) {
          return { outcome: "existing", job: existingByTx };
        }
        return {
          outcome: "conflict",
          code: "TX_ALREADY_USED",
          message: "This payment transaction has already been claimed."
        };
      }
      if (isBusyError(error) && attempt < 5) {
        await sleep(10 + Math.floor(Math.random() * 30));
        continue;
      }
      throw error;
    }
  }

  return {
    outcome: "conflict",
    code: "TX_ALREADY_USED",
    message: "Concurrent payment claim conflict. Please retry."
  };
}

export async function getCoverJobForWallet(
  jobId: string,
  walletAddress: string
): Promise<CoverJobRow | null> {
  const row = await sqlGet<CoverJobRow>(
    "SELECT * FROM mixtape_cover_jobs WHERE job_id = ? AND wallet_address = ?",
    [jobId, walletAddress.toLowerCase()]
  );
  return row ?? null;
}

export type AcquireLeaseResult =
  | { acquired: true; job: CoverJobRow }
  | {
      acquired: false;
      reason: "not_found" | "already_succeeded" | "in_progress" | "exhausted";
      job?: CoverJobRow;
    };

export async function acquireCoverJobLease(params: {
  jobId: string;
  walletAddress: string;
  leaseOwner: string;
  leaseTtlMs: number;
  nowMs?: number;
  prompt?: string;
  title?: string;
}): Promise<AcquireLeaseResult> {
  const nowMs = params.nowMs ?? Date.now();
  const leaseExpiresAt = nowMs + params.leaseTtlMs;
  const wallet = params.walletAddress.toLowerCase();

  const updated = await sqlGet<CoverJobRow>(
    `UPDATE mixtape_cover_jobs
        SET status = 'running',
            lease_owner = ?,
            lease_expires_at = ?,
            lease_fencing_token = lease_fencing_token + 1,
            retry_count = retry_count + 1,
            prompt = COALESCE(NULLIF(?, ''), prompt),
            title = COALESCE(NULLIF(?, ''), title),
            updated_at = ?
      WHERE job_id = ?
        AND wallet_address = ?
        AND retry_count < max_retries
        AND uncertain_timeout_count < max_uncertain_timeouts
        AND (
          status IN ('paid', 'failed_retryable')
          OR (status = 'running' AND COALESCE(lease_expires_at, 0) <= ?)
        )
      RETURNING *`,
    [
      params.leaseOwner,
      leaseExpiresAt,
      params.prompt?.trim() ?? "",
      params.title?.trim() ?? "",
      nowMs,
      params.jobId,
      wallet,
      nowMs
    ]
  );

  if (updated) {
    return { acquired: true, job: updated };
  }

  const existing = await getCoverJobForWallet(params.jobId, wallet);
  if (!existing) return { acquired: false, reason: "not_found" };
  if (existing.status === "succeeded") {
    return { acquired: false, reason: "already_succeeded", job: existing };
  }
  if (existing.status === "running" && (existing.lease_expires_at ?? 0) > nowMs) {
    return { acquired: false, reason: "in_progress", job: existing };
  }
  return { acquired: false, reason: "exhausted", job: existing };
}

export async function renewCoverJobLease(params: {
  jobId: string;
  leaseOwner: string;
  fencingToken: number;
  leaseTtlMs: number;
  nowMs?: number;
}): Promise<boolean> {
  const nowMs = params.nowMs ?? Date.now();
  const result = await sqlRun(
    `UPDATE mixtape_cover_jobs
        SET lease_expires_at = ?,
            updated_at = ?
      WHERE job_id = ?
        AND status = 'running'
        AND lease_owner = ?
        AND lease_fencing_token = ?`,
    [nowMs + params.leaseTtlMs, nowMs, params.jobId, params.leaseOwner, params.fencingToken]
  );
  return result.changes === 1;
}

/**
 * Persists generated image bytes in private durable storage and marks the job succeeded
 * in one fenced transaction. A stale worker whose fencing token was superseded cannot overwrite.
 */
export async function completeCoverJobWithDraft(params: {
  jobId: string;
  fencingToken: number;
  mimeType: string;
  imageBase64: string;
  sha256: string;
  draftExpiresAt: number;
  nowMs?: number;
}): Promise<{ saved: boolean; job?: CoverJobRow }> {
  const nowMs = params.nowMs ?? Date.now();
  let saved = false;
  let updatedJob: CoverJobRow | undefined;

  await withWriteTransaction({
    sqlite: () => {
      const db = getSqliteDatabase();
      const res = db
        .prepare(
          `UPDATE mixtape_cover_jobs
              SET status = 'succeeded',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  last_error_code = NULL,
                  last_error_msg = NULL,
                  draft_mime_type = ?,
                  draft_sha256 = ?,
                  draft_expires_at = ?,
                  updated_at = ?
            WHERE job_id = ?
              AND status = 'running'
              AND lease_fencing_token = ?`
        )
        .run(
          params.mimeType,
          params.sha256,
          params.draftExpiresAt,
          nowMs,
          params.jobId,
          params.fencingToken
        );

      if (res.changes !== 1) return;

      db.prepare(
        `INSERT INTO mixtape_cover_drafts (
          job_id, fencing_token, mime_type, sha256, image_base64, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET
          fencing_token = excluded.fencing_token,
          mime_type = excluded.mime_type,
          sha256 = excluded.sha256,
          image_base64 = excluded.image_base64,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at`
      ).run(
        params.jobId,
        params.fencingToken,
        params.mimeType,
        params.sha256,
        params.imageBase64,
        nowMs,
        params.draftExpiresAt
      );

      updatedJob = db
        .prepare("SELECT * FROM mixtape_cover_jobs WHERE job_id = ?")
        .get(params.jobId) as CoverJobRow | undefined;
      saved = true;
    },
    libsql: async (tx) => {
      const res = await txRun(
        tx,
        `UPDATE mixtape_cover_jobs
            SET status = 'succeeded',
                lease_owner = NULL,
                lease_expires_at = NULL,
                last_error_code = NULL,
                last_error_msg = NULL,
                draft_mime_type = ?,
                draft_sha256 = ?,
                draft_expires_at = ?,
                updated_at = ?
          WHERE job_id = ?
            AND status = 'running'
            AND lease_fencing_token = ?`,
        [
          params.mimeType,
          params.sha256,
          params.draftExpiresAt,
          nowMs,
          params.jobId,
          params.fencingToken
        ]
      );

      if (res.changes !== 1) return;

      await txRun(
        tx,
        `INSERT INTO mixtape_cover_drafts (
          job_id, fencing_token, mime_type, sha256, image_base64, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET
          fencing_token = excluded.fencing_token,
          mime_type = excluded.mime_type,
          sha256 = excluded.sha256,
          image_base64 = excluded.image_base64,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at`,
        [
          params.jobId,
          params.fencingToken,
          params.mimeType,
          params.sha256,
          params.imageBase64,
          nowMs,
          params.draftExpiresAt
        ]
      );

      updatedJob = await txGet<CoverJobRow>(
        tx,
        "SELECT * FROM mixtape_cover_jobs WHERE job_id = ?",
        [params.jobId]
      );
      saved = true;
    }
  });

  return { saved, job: updatedJob };
}

export async function failCoverJob(params: {
  jobId: string;
  fencingToken: number;
  errorCode: string;
  errorMessage: string;
  isUncertainTimeout: boolean;
  nowMs?: number;
}): Promise<{ updated: boolean; job?: CoverJobRow }> {
  const nowMs = params.nowMs ?? Date.now();
  const incTimeout = params.isUncertainTimeout ? 1 : 0;

  const updatedJob = await sqlGet<CoverJobRow>(
    `UPDATE mixtape_cover_jobs
        SET uncertain_timeout_count = uncertain_timeout_count + ?,
            status = CASE
              WHEN retry_count >= max_retries
                OR (uncertain_timeout_count + ?) >= max_uncertain_timeouts
              THEN 'failed_exhausted'
              ELSE 'failed_retryable'
            END,
            lease_owner = NULL,
            lease_expires_at = NULL,
            last_error_code = ?,
            last_error_msg = ?,
            updated_at = ?
      WHERE job_id = ?
        AND status = 'running'
        AND lease_fencing_token = ?
      RETURNING *`,
    [
      incTimeout,
      incTimeout,
      params.errorCode.slice(0, 64),
      params.errorMessage.slice(0, 280),
      nowMs,
      params.jobId,
      params.fencingToken
    ]
  );

  return { updated: Boolean(updatedJob), job: updatedJob };
}

export async function listRecoverableCoverJobs(
  walletAddress: string,
  chainId: number,
  nowMs = Date.now()
): Promise<CoverJobRow[]> {
  return sqlAll<CoverJobRow>(
    `SELECT * FROM mixtape_cover_jobs
      WHERE wallet_address = ?
        AND chain_id = ?
        AND (
          (status IN ('paid', 'failed_retryable')
            AND retry_count < max_retries
            AND uncertain_timeout_count < max_uncertain_timeouts)
          OR (status = 'running'
            AND COALESCE(lease_expires_at, 0) <= ?
            AND retry_count < max_retries
            AND uncertain_timeout_count < max_uncertain_timeouts)
          OR (status = 'succeeded' AND commit_status <> 'committed')
        )
      ORDER BY updated_at DESC
      LIMIT 10`,
    [walletAddress.toLowerCase(), chainId, nowMs]
  );
}

export async function getCoverDraftForWallet(
  jobId: string,
  walletAddress: string
): Promise<CoverDraftRow | null> {
  const row = await sqlGet<CoverDraftRow>(
    `SELECT j.job_id, j.chain_id, j.wallet_address, j.status,
            d.fencing_token, d.mime_type, d.sha256, d.image_base64, d.expires_at
       FROM mixtape_cover_jobs j
       JOIN mixtape_cover_drafts d ON d.job_id = j.job_id
      WHERE j.job_id = ?
        AND j.wallet_address = ?
        AND j.status = 'succeeded'`,
    [jobId, walletAddress.toLowerCase()]
  );
  return row ?? null;
}

export type ClaimCommitLockResult =
  | { state: "locked"; job: CoverJobRow }
  | { state: "already_committed"; job: CoverJobRow }
  | { state: "in_progress"; job: CoverJobRow }
  | { state: "not_ready"; job?: CoverJobRow };

export async function claimCoverCommitLock(params: {
  jobId: string;
  walletAddress: string;
  commitLeaseOwner: string;
  commitLeaseTtlMs: number;
  nowMs?: number;
}): Promise<ClaimCommitLockResult> {
  const nowMs = params.nowMs ?? Date.now();
  const wallet = params.walletAddress.toLowerCase();

  const locked = await sqlGet<CoverJobRow>(
    `UPDATE mixtape_cover_jobs
        SET commit_status = 'committing',
            commit_lease_owner = ?,
            commit_lease_expires_at = ?,
            updated_at = ?
      WHERE job_id = ?
        AND wallet_address = ?
        AND status = 'succeeded'
        AND (
          commit_status = 'none'
          OR (commit_status = 'committing' AND COALESCE(commit_lease_expires_at, 0) <= ?)
        )
      RETURNING *`,
    [
      params.commitLeaseOwner,
      nowMs + params.commitLeaseTtlMs,
      nowMs,
      params.jobId,
      wallet,
      nowMs
    ]
  );

  if (locked) {
    return { state: "locked", job: locked };
  }

  const existing = await getCoverJobForWallet(params.jobId, wallet);
  if (!existing || existing.status !== "succeeded") {
    return { state: "not_ready", job: existing ?? undefined };
  }
  if (existing.commit_status === "committed" && existing.grove_uri) {
    return { state: "already_committed", job: existing };
  }
  return { state: "in_progress", job: existing };
}

export async function completeCoverCommit(params: {
  jobId: string;
  commitLeaseOwner: string;
  groveUri: string;
  groveStorageKey: string;
  groveUrl: string;
  nowMs?: number;
}): Promise<boolean> {
  const nowMs = params.nowMs ?? Date.now();
  const result = await sqlRun(
    `UPDATE mixtape_cover_jobs
        SET commit_status = 'committed',
            commit_lease_owner = NULL,
            commit_lease_expires_at = NULL,
            grove_uri = ?,
            grove_storage_key = ?,
            grove_url = ?,
            updated_at = ?
      WHERE job_id = ?
        AND commit_status = 'committing'
        AND commit_lease_owner = ?`,
    [
      params.groveUri,
      params.groveStorageKey,
      params.groveUrl,
      nowMs,
      params.jobId,
      params.commitLeaseOwner
    ]
  );
  return result.changes === 1;
}

export async function releaseCoverCommitLock(params: {
  jobId: string;
  commitLeaseOwner: string;
  nowMs?: number;
}): Promise<void> {
  const nowMs = params.nowMs ?? Date.now();
  await sqlRun(
    `UPDATE mixtape_cover_jobs
        SET commit_status = 'none',
            commit_lease_owner = NULL,
            commit_lease_expires_at = NULL,
            updated_at = ?
      WHERE job_id = ?
        AND commit_status = 'committing'
        AND commit_lease_owner = ?`,
    [nowMs, params.jobId, params.commitLeaseOwner]
  );
}

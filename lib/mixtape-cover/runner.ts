import { createHash, randomUUID } from "node:crypto";
import type { ResolvedCoverChainConfig } from "./config";
import {
  acquireCoverJobLease,
  completeCoverJobWithDraft,
  failCoverJob,
  getCoverJobForWallet,
  isCoverEmergencyOffInDb,
  releaseCoverJobLeaseWithoutPenalty,
  renewCoverJobLease,
  reserveGeminiCallBudget,
  toCoverJobSummary
} from "./db";
import {
  CoverProviderError,
  generateCoverImage,
  resolveGeminiCoverModel,
  type GeneratedCoverImage
} from "./gemini";
import type { CoverJobSummary } from "./types";

export type CoverRunnerResult =
  | { ok: true; status: 200; job: CoverJobSummary }
  | {
      ok: false;
      status: 404 | 409 | 422 | 502 | 503 | 504;
      code: string;
      error: string;
      retryable: boolean;
      job?: CoverJobSummary;
    };

export type CoverRunnerDeps = {
  generateImpl?: (
    prompt: string,
    options: { signal: AbortSignal }
  ) => Promise<GeneratedCoverImage>;
  isEmergencyOffImpl?: () => Promise<boolean>;
  reserveBudgetImpl?: typeof reserveGeminiCallBudget;
  nowMs?: () => number;
};

export async function executeCoverJobGeneration(params: {
  jobId: string;
  walletAddress: string;
  prompt?: string;
  title?: string;
  config: Pick<
    ResolvedCoverChainConfig,
    "chainId" | "maxGeminiCalls" | "leaseTtlMs" | "leaseRenewIntervalMs" | "geminiTimeoutMs" | "draftTtlMs"
  >;
  deps?: CoverRunnerDeps;
}): Promise<CoverRunnerResult> {
  const nowFn = params.deps?.nowMs ?? Date.now;
  const leaseOwner = randomUUID();

  const acquisition = await acquireCoverJobLease({
    jobId: params.jobId,
    walletAddress: params.walletAddress,
    leaseOwner,
    leaseTtlMs: params.config.leaseTtlMs,
    nowMs: nowFn(),
    prompt: params.prompt,
    title: params.title
  });

  if (!acquisition.acquired) {
    if (acquisition.reason === "not_found") {
      return {
        ok: false,
        status: 404,
        code: "JOB_NOT_FOUND",
        error: "Paid cover job not found.",
        retryable: false
      };
    }
    if (acquisition.reason === "already_succeeded" && acquisition.job) {
      return {
        ok: true,
        status: 200,
        job: toCoverJobSummary(acquisition.job, nowFn())
      };
    }
    if (acquisition.reason === "in_progress") {
      return {
        ok: false,
        status: 409,
        code: "JOB_IN_PROGRESS",
        error: "This cover is already being generated.",
        retryable: false,
        job: acquisition.job ? toCoverJobSummary(acquisition.job, nowFn()) : undefined
      };
    }
    return {
      ok: false,
      status: 422,
      code:
        acquisition.job?.last_error_code === "PROVIDER_TIMEOUT"
          ? "PROVIDER_TIMEOUT_CAP"
          : "RETRY_LIMIT_REACHED",
      error:
        acquisition.job?.last_error_code === "PROVIDER_TIMEOUT"
          ? "Generation stopped after an uncertain provider timeout to avoid duplicate renders. Please keep your receipt for support."
          : "Retry limit reached for this paid cover job. Please keep your receipt for support.",
      retryable: false,
      job: acquisition.job ? toCoverJobSummary(acquisition.job, nowFn()) : undefined
    };
  }

  const leasedJob = acquisition.job;
  const fencingToken = leasedJob.lease_fencing_token;
  const effectivePrompt = (params.prompt?.trim() || leasedJob.prompt).trim();

  let emergencyOff = false;
  let budget: Awaited<ReturnType<typeof reserveGeminiCallBudget>>;
  try {
    const checkEmergencyOff = params.deps?.isEmergencyOffImpl ?? isCoverEmergencyOffInDb;
    emergencyOff = await checkEmergencyOff();
    if (emergencyOff) {
      const released = await releaseCoverJobLeaseWithoutPenalty({
        jobId: leasedJob.job_id,
        fencingToken,
        errorCode: "COVER_EMERGENCY_STOPPED",
        errorMessage: "Mixtape cover generation is temporarily paused.",
        nowMs: nowFn()
      });
      return {
        ok: false,
        status: 503,
        code: "COVER_EMERGENCY_STOPPED",
        error: "Mixtape cover generation is temporarily paused. Your payment is preserved for free recovery.",
        retryable: true,
        job: released.job ? toCoverJobSummary(released.job, nowFn()) : undefined
      };
    }

    const reserveBudget = params.deps?.reserveBudgetImpl ?? reserveGeminiCallBudget;
    budget = await reserveBudget({
      chainId: params.config.chainId,
      jobId: leasedJob.job_id,
      walletAddress: params.walletAddress,
      model: resolveGeminiCoverModel(),
      maxCalls: params.config.maxGeminiCalls,
      nowMs: nowFn()
    });
  } catch {
    const released = await releaseCoverJobLeaseWithoutPenalty({
      jobId: leasedJob.job_id,
      fencingToken,
      errorCode: "PRE_PROVIDER_ERROR",
      errorMessage: "Temporary service error before cover generation.",
      nowMs: nowFn()
    }).catch(() => ({ updated: false, job: undefined }));
    return {
      ok: false,
      status: 503,
      code: "PRE_PROVIDER_ERROR",
      error:
        "Temporary service error before cover generation. You can retry free without paying CRTVAI again.",
      retryable: true,
      job: released.job ? toCoverJobSummary(released.job, nowFn()) : undefined
    };
  }

  if (!budget.allowed) {
    const released = await releaseCoverJobLeaseWithoutPenalty({
      jobId: leasedJob.job_id,
      fencingToken,
      errorCode: "GEMINI_SPEND_LIMIT_REACHED",
      errorMessage: "Pilot Gemini spending limit reached.",
      nowMs: nowFn()
    }).catch(() => ({ updated: false, job: undefined }));
    return {
      ok: false,
      status: 503,
      code: "GEMINI_SPEND_LIMIT_REACHED",
      error:
        "Pilot Gemini spending limit reached. Your payment is preserved and can be recovered once the limit is raised.",
      retryable: true,
      job: released.job ? toCoverJobSummary(released.job, nowFn()) : undefined
    };
  }

  const abortController = new AbortController();
  let renewalLost = false;
  let timedOut = false;

  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    abortController.abort(new CoverProviderError("Cover generation timed out.", "PROVIDER_TIMEOUT", true));
  }, params.config.geminiTimeoutMs);
  if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();

  const heartbeatTimer = setInterval(() => {
    void renewCoverJobLease({
      jobId: leasedJob.job_id,
      leaseOwner,
      fencingToken,
      leaseTtlMs: params.config.leaseTtlMs,
      nowMs: nowFn()
    })
      .then((renewed) => {
        if (!renewed) {
          renewalLost = true;
          abortController.abort(new Error("LEASE_LOST"));
        }
      })
      .catch(() => {
        // Transient DB failure during heartbeat; fencing token guards final write.
      });
  }, params.config.leaseRenewIntervalMs);
  if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  try {
    const generateFn =
      params.deps?.generateImpl ??
      ((p: string, opts: { signal: AbortSignal }) => generateCoverImage(p, opts));

    const image = await generateFn(effectivePrompt, { signal: abortController.signal });
    const bytes = Buffer.from(image.base64, "base64");
    if (bytes.byteLength === 0) {
      throw new CoverProviderError("Provider returned empty image data.", "PROVIDER_ERROR", false);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const completedAt = nowFn();

    const completed = await completeCoverJobWithDraft({
      jobId: leasedJob.job_id,
      fencingToken,
      mimeType: image.mimeType,
      imageBase64: image.base64,
      sha256,
      draftExpiresAt: completedAt + params.config.draftTtlMs,
      nowMs: completedAt
    });

    if (!completed.saved || !completed.job) {
      const current = await getCoverJobForWallet(leasedJob.job_id, params.walletAddress);
      if (current?.status === "succeeded") {
        return {
          ok: true,
          status: 200,
          job: toCoverJobSummary(current, nowFn())
        };
      }
      return {
        ok: false,
        status: 409,
        code: "STALE_WORKER",
        error: "Another worker took over this generation job.",
        retryable: false,
        job: current ? toCoverJobSummary(current, nowFn()) : undefined
      };
    }

    return {
      ok: true,
      status: 200,
      job: toCoverJobSummary(completed.job, nowFn())
    };
  } catch (error) {
    if (renewalLost) {
      const current = await getCoverJobForWallet(leasedJob.job_id, params.walletAddress);
      if (current?.status === "succeeded") {
        return { ok: true, status: 200, job: toCoverJobSummary(current, nowFn()) };
      }
      return {
        ok: false,
        status: 409,
        code: "STALE_WORKER",
        error: "Generation lease was superseded by a newer retry.",
        retryable: false,
        job: current ? toCoverJobSummary(current, nowFn()) : undefined
      };
    }

    const isProviderError = error instanceof CoverProviderError;
    const isUncertainTimeout =
      timedOut || (isProviderError ? error.isUncertainTimeout : false);
    const errorCode = timedOut
      ? "PROVIDER_TIMEOUT"
      : isProviderError
        ? error.code
        : "PROVIDER_ERROR";
    const errorMessage = isProviderError
      ? error.message
      : error instanceof Error
        ? error.message
        : "Cover generation failed.";

    const failed = await failCoverJob({
      jobId: leasedJob.job_id,
      fencingToken,
      errorCode,
      errorMessage,
      isUncertainTimeout,
      nowMs: nowFn()
    });

    if (!failed.updated || !failed.job) {
      const current = await getCoverJobForWallet(leasedJob.job_id, params.walletAddress);
      if (current?.status === "succeeded") {
        return { ok: true, status: 200, job: toCoverJobSummary(current, nowFn()) };
      }
      return {
        ok: false,
        status: 409,
        code: "STALE_WORKER",
        error: "Generation lease was superseded.",
        retryable: false,
        job: current ? toCoverJobSummary(current, nowFn()) : undefined
      };
    }

    const retryable = failed.job.status === "failed_retryable";
    return {
      ok: false,
      status: isUncertainTimeout ? 504 : errorCode === "SAFETY_BLOCKED" ? 422 : 502,
      code: errorCode,
      error: retryable
        ? `${errorMessage} You can retry free without paying CRTVAI again.`
        : errorMessage,
      retryable,
      job: toCoverJobSummary(failed.job, nowFn())
    };
  } finally {
    clearTimeout(deadlineTimer);
    clearInterval(heartbeatTimer);
  }
}

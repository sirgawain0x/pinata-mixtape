import { createHash, randomUUID } from "node:crypto";
import { File as BufferFile } from "node:buffer";
import {
  StorageClient,
  immutable,
  production,
  type EnvironmentConfig
} from "@lens-chain/storage-client";
import { resolveCoverGroveConfig, type ResolvedCoverGroveConfig } from "./config";
import {
  claimCoverCommitLock,
  completeCoverCommit,
  getCoverDraftForWallet,
  releaseCoverCommitLock
} from "./db";
import type { CoverCommitResponse } from "./types";

const FileImpl = globalThis.File ?? BufferFile;

export type GroveCoverUploadResult = {
  uri: string;
  storageKey: string;
  url: string;
};

export type CoverCommitOutcome =
  | { ok: true; result: CoverCommitResponse }
  | { ok: false; status: 404 | 409 | 422 | 502; code: string; error: string };

function extensionForMime(mimeType: string): string {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  return "jpg";
}

function buildGroveEnvironment(groveConfig: ResolvedCoverGroveConfig): EnvironmentConfig {
  return {
    ...production,
    name: groveConfig.environment === "sepolia" ? "mixtape-cover-sepolia" : "mixtape-cover-mainnet",
    backend: groveConfig.backendUrl || production.backend,
    defaultChainId: groveConfig.chainId
  };
}

async function defaultUploadToLensGrove(params: {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
  groveConfig: ResolvedCoverGroveConfig;
}): Promise<GroveCoverUploadResult> {
  const env = buildGroveEnvironment(params.groveConfig);
  const client = StorageClient.create(env);
  const file = new FileImpl(
    [Uint8Array.from(params.bytes)],
    params.fileName,
    { type: params.mimeType }
  );

  const response = await client.uploadFile(file as unknown as File, {
    acl: immutable(params.groveConfig.chainId)
  });

  const uri = response.uri || `lens://${response.storageKey}`;
  const url = response.gatewayUrl || client.resolve(uri);
  return {
    uri,
    storageKey: response.storageKey,
    url
  };
}

/**
 * Idempotently commits a completed cover draft from private durable storage to Lens Grove.
 * Each completed job uploads exactly once and returns the persisted URI on subsequent calls.
 */
export async function commitCoverJobToGrove(params: {
  jobId: string;
  walletAddress: string;
  commitLeaseTtlMs?: number;
  uploaderOverride?: (input: {
    bytes: Buffer;
    mimeType: string;
    fileName: string;
    groveConfig: ResolvedCoverGroveConfig;
  }) => Promise<GroveCoverUploadResult>;
  nowMs?: () => number;
}): Promise<CoverCommitOutcome> {
  const nowFn = params.nowMs ?? Date.now;
  const commitLeaseOwner = randomUUID();

  const lock = await claimCoverCommitLock({
    jobId: params.jobId,
    walletAddress: params.walletAddress,
    commitLeaseOwner,
    commitLeaseTtlMs: params.commitLeaseTtlMs ?? 60_000,
    nowMs: nowFn()
  });

  if (lock.state === "already_committed") {
    return {
      ok: true,
      result: {
        jobId: lock.job.job_id,
        groveUri: lock.job.grove_uri!,
        groveUrl: lock.job.grove_url || "",
        storageKey: lock.job.grove_storage_key || "",
        alreadyCommitted: true
      }
    };
  }

  if (lock.state === "in_progress") {
    return {
      ok: false,
      status: 409,
      code: "COMMIT_IN_PROGRESS",
      error: "This cover is currently being saved to Lens Grove. Please wait a moment."
    };
  }

  if (lock.state === "not_ready") {
    return {
      ok: false,
      status: lock.job ? 422 : 404,
      code: lock.job ? "JOB_NOT_READY" : "JOB_NOT_FOUND",
      error: lock.job
        ? "Cover generation must succeed before saving to Lens Grove."
        : "Cover job not found."
    };
  }

  try {
    const groveConfig = resolveCoverGroveConfig(lock.job.chain_id);
    const draft = await getCoverDraftForWallet(lock.job.job_id, params.walletAddress);
    if (!draft) {
      await releaseCoverCommitLock({ jobId: lock.job.job_id, commitLeaseOwner, nowMs: nowFn() });
      return {
        ok: false,
        status: 404,
        code: "DRAFT_NOT_FOUND",
        error: "Stored cover draft could not be found."
      };
    }

    const bytes = Buffer.from(draft.image_base64, "base64");
    const actualSha256 = createHash("sha256").update(bytes).digest("hex");
    if (actualSha256 !== draft.sha256 || (lock.job.draft_sha256 && actualSha256 !== lock.job.draft_sha256)) {
      await releaseCoverCommitLock({ jobId: lock.job.job_id, commitLeaseOwner, nowMs: nowFn() });
      return {
        ok: false,
        status: 422,
        code: "DRAFT_INTEGRITY_ERROR",
        error: "Stored cover integrity check failed."
      };
    }

    const uploadFn = params.uploaderOverride ?? defaultUploadToLensGrove;
    const fileName = `mixtape-cover-${lock.job.job_id}.${extensionForMime(draft.mime_type)}`;
    const uploaded = await uploadFn({
      bytes,
      mimeType: draft.mime_type,
      fileName,
      groveConfig
    });

    const saved = await completeCoverCommit({
      jobId: lock.job.job_id,
      commitLeaseOwner,
      groveUri: uploaded.uri,
      groveStorageKey: uploaded.storageKey,
      groveUrl: uploaded.url,
      nowMs: nowFn()
    });

    if (!saved) {
      await releaseCoverCommitLock({ jobId: lock.job.job_id, commitLeaseOwner, nowMs: nowFn() });
      return {
        ok: false,
        status: 409,
        code: "COMMIT_SUPERSEDED",
        error: "Another save request completed first. Refresh to load the saved cover."
      };
    }

    return {
      ok: true,
      result: {
        jobId: lock.job.job_id,
        groveUri: uploaded.uri,
        groveUrl: uploaded.url,
        storageKey: uploaded.storageKey,
        alreadyCommitted: false
      }
    };
  } catch (error) {
    await releaseCoverCommitLock({ jobId: lock.job.job_id, commitLeaseOwner, nowMs: nowFn() });
    const message = error instanceof Error ? error.message : "Could not upload cover to Lens Grove.";
    return {
      ok: false,
      status: 502,
      code: "GROVE_UPLOAD_FAILED",
      error: message
    };
  }
}

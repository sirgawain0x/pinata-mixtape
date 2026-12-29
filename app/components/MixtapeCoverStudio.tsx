"use client";

import { usePrivy, useWallets } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { encodeFunctionData, erc20Abi, formatUnits, type Address, type Hex } from "viem";
import type {
  CoverApiErrorPayload,
  CoverCommitResponse,
  CoverConfigResponse,
  CoverJobSummary,
  CoverQuoteResponse
} from "../../lib/mixtape-cover/types";
import { resolveMixCoverDisplayUrl } from "../../lib/mixtape-cover/cover-url";
import MixtapeCoverMockup from "./MixtapeCoverMockup";

const API_BASE = "/app/api/mixtape-cover";

const STYLE_CHIPS = [
  "90s boom bap street collage, grainy 35mm film",
  "Synthwave sunset grid with neon chrome cassette",
  "Lo-fi rainy Tokyo café window at midnight",
  "Psychedelic vinyl sleeve, bold vintage risograph"
] as const;

export type MixtapeCoverStudioProps = {
  title: string;
  currentCoverUrl?: string;
  onUseCover: (cover: { groveUri: string; groveUrl: string; jobId: string }) => void;
};

type StudioStep =
  | "idle"
  | "quoting"
  | "awaiting_wallet"
  | "confirming_tx"
  | "generating"
  | "committing";

function formatToken(wei: string, decimals: number): string {
  try {
    return formatUnits(BigInt(wei), decimals);
  } catch {
    return wei;
  }
}

function resolveDisplayCover(uri?: string | null): string | null {
  const trimmed = uri?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/app/api/mixtape-cover/jobs/")) return trimmed;
  return resolveMixCoverDisplayUrl(trimmed);
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json().catch(() => ({}))) as T;
}

export default function MixtapeCoverStudio({
  title,
  currentCoverUrl,
  onUseCover
}: MixtapeCoverStudioProps) {
  const { authenticated, getAccessToken, login } = usePrivy();
  const { wallets } = useWallets();

  const [config, setConfig] = useState<CoverConfigResponse | null>(null);
  const [configError, setConfigError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [step, setStep] = useState<StudioStep>("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [activeJob, setActiveJob] = useState<CoverJobSummary | null>(null);
  const [recoverableJobs, setRecoverableJobs] = useState<CoverJobSummary[]>([]);
  const [appliedGroveUri, setAppliedGroveUri] = useState<string>(currentCoverUrl ?? "");

  const busy = step !== "idle";

  const authHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = await getAccessToken().catch(() => null);
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }, [getAccessToken]);

  const loadRecoverable = useCallback(async () => {
    if (!authenticated) return;
    try {
      const headers = await authHeaders();
      const response = await fetch(`${API_BASE}/recoverable`, {
        method: "GET",
        headers,
        cache: "no-store"
      });
      if (!response.ok) return;
      const data = await readJson<{ jobs?: CoverJobSummary[] }>(response);
      const jobs = Array.isArray(data.jobs) ? data.jobs : [];
      setRecoverableJobs(jobs);

      const readyUncommitted = jobs.find(
        (job) => job.status === "succeeded" && job.commitStatus !== "committed" && job.previewUrl
      );
      if (readyUncommitted) {
        setActiveJob((current) => current ?? readyUncommitted);
        if (readyUncommitted.prompt) {
          setPrompt((current) => current || readyUncommitted.prompt);
        }
      }
    } catch {
      // Non-fatal; user can still generate normally.
    }
  }, [authHeaders, authenticated]);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/config`, { cache: "no-store" })
      .then(async (response) => {
        const data = await readJson<CoverConfigResponse>(response);
        if (!cancelled) setConfig(data);
      })
      .catch(() => {
        if (!cancelled) setConfigError("Could not load cover generator configuration.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void loadRecoverable();
  }, [loadRecoverable]);

  const sendErc20Transfer = useCallback(
    async (quote: CoverQuoteResponse): Promise<Hex> => {
      const wallet =
        wallets.find((w) => w.address.toLowerCase() === quote.walletAddress.toLowerCase()) ??
        wallets.find((w) => w.walletClientType === "privy" || w.walletClientType === "privy-v2") ??
        wallets.find((w) => w.type === "ethereum");
      if (!wallet) {
        throw new Error("Connect your Privy wallet to pay in CRTVAI.");
      }

      if (typeof wallet.switchChain === "function") {
        await wallet.switchChain(quote.chainId);
      }

      const provider = await wallet.getEthereumProvider();
      const data = encodeFunctionData({
        abi: erc20Abi,
        functionName: "transfer",
        args: [quote.treasuryAddress as Address, BigInt(quote.amountWei)]
      });

      const txHash = (await provider.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: wallet.address,
            to: quote.tokenAddress,
            data
          }
        ]
      })) as Hex;

      if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
        throw new Error("Wallet did not return a valid transaction hash.");
      }
      return txHash;
    },
    [wallets]
  );

  const handleGenerate = useCallback(async () => {
    if (busy) return;
    if (!authenticated) {
      login();
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length < 3) {
      setErrorMessage("Describe the cover you want to generate (at least 3 characters).");
      return;
    }
    if (!config?.enabled || !config.generatePriceWei) {
      setErrorMessage(config?.reason || "Cover generation is currently unavailable.");
      return;
    }

    setErrorMessage("");
    setStatusMessage("Requesting payment quote…");
    setStep("quoting");

    try {
      const headers = await authHeaders();
      const quoteRes = await fetch(`${API_BASE}/quote`, {
        method: "POST",
        headers,
        body: JSON.stringify({ chainId: config.chainId })
      });
      const quoteData = await readJson<CoverQuoteResponse & CoverApiErrorPayload>(quoteRes);
      if (!quoteRes.ok || !quoteData.quoteId) {
        throw new Error(quoteData.error || "Could not request a CRTVAI payment quote.");
      }

      if (BigInt(quoteData.balanceWei) < BigInt(quoteData.amountWei)) {
        const needed = formatToken(quoteData.amountWei, config.tokenDecimals);
        const have = formatToken(quoteData.balanceWei, config.tokenDecimals);
        throw new Error(
          `Insufficient ${config.tokenSymbol} on ${config.chainName}. Need ${needed}, have ${have}.`
        );
      }

      setStep("awaiting_wallet");
      setStatusMessage(
        `Confirm ${formatToken(quoteData.amountWei, config.tokenDecimals)} ${config.tokenSymbol} transfer in your wallet…`
      );
      const txHash = await sendErc20Transfer(quoteData);

      // Register txHash immediately before expiry so late confirmations remain recoverable.
      void fetch(`${API_BASE}/quote`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ quoteId: quoteData.quoteId, txHash })
      }).catch(() => {});

      setStep("confirming_tx");
      setStatusMessage(`Waiting for confirmation on ${config.chainName}…`);

      let generateRes: Response | null = null;
      let generateData: (CoverApiErrorPayload & { job?: CoverJobSummary }) | null = null;

      for (let attempt = 0; attempt < 15; attempt++) {
        generateRes = await fetch(`${API_BASE}/generate`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            quoteId: quoteData.quoteId,
            txHash,
            prompt: trimmedPrompt,
            title: title.trim()
          })
        });
        generateData = await readJson<CoverApiErrorPayload & { job?: CoverJobSummary }>(generateRes);
        if (generateRes.status === 202) {
          setStatusMessage(generateData.error || `Waiting for confirmations on ${config.chainName}…`);
          await new Promise((resolve) => setTimeout(resolve, 2500));
          continue;
        }
        break;
      }

      if (!generateRes || !generateData) {
        throw new Error("Could not reach cover generation endpoint.");
      }

      if (generateData.job) {
        setActiveJob(generateData.job);
      }

      if (!generateRes.ok) {
        if (generateData.retryable) {
          setErrorMessage(
            generateData.error ||
              "Generation failed after payment. Retry free without paying CRTVAI again."
          );
          await loadRecoverable();
          return;
        }
        throw new Error(generateData.error || "Cover generation failed.");
      }

      setStatusMessage("Cover ready! Preview it above and click Use This Cover.");
      await loadRecoverable();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Could not generate cover.");
      setStatusMessage("");
    } finally {
      setStep("idle");
    }
  }, [authHeaders, authenticated, busy, config, loadRecoverable, login, prompt, sendErc20Transfer, title]);

  const handleRetryFree = useCallback(
    async (job: CoverJobSummary) => {
      if (busy) return;
      setErrorMessage("");
      setStatusMessage("Retrying your paid cover job (0 CRTVAI)…");
      setStep("generating");

      try {
        const headers = await authHeaders();
        const trimmedPrompt = prompt.trim();
        const response = await fetch(`${API_BASE}/jobs/${encodeURIComponent(job.jobId)}/retry`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...(trimmedPrompt.length >= 3 ? { prompt: trimmedPrompt } : {}),
            ...(title.trim() ? { title: title.trim() } : {})
          })
        });
        const data = await readJson<CoverApiErrorPayload & { job?: CoverJobSummary }>(response);
        if (data.job) {
          setActiveJob(data.job);
        }
        if (!response.ok) {
          throw new Error(data.error || "Retry failed. Please keep your receipt for support.");
        }
        setStatusMessage("Cover ready! Click Use This Cover to save it to Lens Grove.");
        await loadRecoverable();
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : "Could not retry cover job.");
        setStatusMessage("");
      } finally {
        setStep("idle");
      }
    },
    [authHeaders, busy, loadRecoverable, prompt, title]
  );

  const handleUseThisCover = useCallback(async () => {
    if (!activeJob || activeJob.status !== "succeeded" || busy) return;
    setErrorMessage("");
    setStatusMessage("Saving cover to Lens Grove…");
    setStep("committing");

    try {
      const headers = await authHeaders();
      const response = await fetch(
        `${API_BASE}/jobs/${encodeURIComponent(activeJob.jobId)}/commit`,
        {
          method: "POST",
          headers
        }
      );
      const data = await readJson<CoverCommitResponse & CoverApiErrorPayload>(response);
      if (!response.ok || !data.groveUri) {
        throw new Error(data.error || "Could not save cover to Lens Grove.");
      }

      setAppliedGroveUri(data.groveUri);
      setActiveJob((current) =>
        current
          ? {
              ...current,
              commitStatus: "committed",
              groveUri: data.groveUri,
              groveUrl: data.groveUrl,
              groveStorageKey: data.storageKey
            }
          : current
      );
      onUseCover({
        groveUri: data.groveUri,
        groveUrl: data.groveUrl,
        jobId: data.jobId
      });
      setStatusMessage(
        data.alreadyCommitted
          ? "Saved cover attached to your playlist."
          : "Cover saved to Lens Grove and attached to your playlist."
      );
      await loadRecoverable();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Could not save cover.");
      setStatusMessage("");
    } finally {
      setStep("idle");
    }
  }, [activeJob, authHeaders, busy, loadRecoverable, onUseCover]);

  const priceLabel =
    config?.generatePriceWei
      ? `${formatToken(config.generatePriceWei, config.tokenDecimals)} ${config.tokenSymbol}`
      : null;

  const retryableJob = recoverableJobs.find((job) => job.canRetry);
  const previewSrc =
    activeJob?.previewUrl ??
    resolveDisplayCover(activeJob?.groveUri ?? appliedGroveUri ?? currentCoverUrl);

  const loadingLabel =
    step === "quoting"
      ? "Getting quote…"
      : step === "awaiting_wallet"
        ? "Confirm in wallet…"
        : step === "confirming_tx"
          ? "Confirming on-chain…"
          : step === "committing"
            ? "Saving to Lens Grove…"
            : "Generating cover…";

  return (
    <div className="mt-cover-studio">
      <div className="mt-cover-studio-preview">
        <MixtapeCoverMockup
          title={title}
          imageUrl={previewSrc}
          loading={busy}
          loadingLabel={loadingLabel}
        />
        {config ? (
          <p className="mt-cover-meta">
            <span>{config.chainName}</span>
            {priceLabel ? <span> · {priceLabel} per cover</span> : null}
            {!config.mainnetEnabled ? <span> · Mainnet disabled</span> : null}
          </p>
        ) : null}
      </div>

      <div className="mt-cover-studio-controls">
        {configError ? <p className="signin-error" role="alert">{configError}</p> : null}
        {config && !config.enabled ? (
          <p className="editor-ai-status" role="status">
            {config.reason || "Cover generation is currently unavailable."}
          </p>
        ) : null}

        {retryableJob ? (
          <div className="mt-cover-recovery" role="status">
            <p>
              <strong>Paid cover ready to retry.</strong>{" "}
              Finish generating without paying {config?.tokenSymbol || "CRTVAI"} again (
              {retryableJob.retryCount}/{retryableJob.maxRetries} attempts used).
            </p>
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void handleRetryFree(retryableJob)}
            >
              Retry Free (0 {config?.tokenSymbol || "CRTVAI"})
            </button>
          </div>
        ) : null}

        <label className="modal-field">
          <span>Cover prompt</span>
          <textarea
            rows={3}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="Describe your mixtape cover art (mood, colors, scene, vintage style)…"
            disabled={busy}
            maxLength={1000}
          />
        </label>

        <div className="mt-cover-chips" aria-label="Prompt ideas">
          {STYLE_CHIPS.map((chip) => (
            <button
              key={chip}
              type="button"
              className="mt-cover-chip"
              disabled={busy}
              onClick={() => setPrompt(chip)}
            >
              {chip}
            </button>
          ))}
        </div>

        <div className="mt-cover-actions">
          {!authenticated ? (
            <button type="button" className="mt-primary" onClick={login}>
              Sign in to generate cover
            </button>
          ) : (
            <button
              type="button"
              className="mt-primary"
              disabled={busy || !config?.enabled || prompt.trim().length < 3}
              onClick={() => void handleGenerate()}
            >
              {busy && step !== "committing"
                ? loadingLabel
                : priceLabel
                  ? `Generate Cover (${priceLabel})`
                  : "Generate Cover"}
            </button>
          )}

          {activeJob?.status === "succeeded" ? (
            <button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void handleUseThisCover()}
            >
              {step === "committing"
                ? "Saving to Lens Grove…"
                : activeJob.commitStatus === "committed"
                  ? "Use This Cover (Saved)"
                  : "Use This Cover"}
            </button>
          ) : null}
        </div>

        {statusMessage ? <p className="editor-ai-status" role="status">{statusMessage}</p> : null}
        {errorMessage ? <p className="signin-error" role="alert">{errorMessage}</p> : null}
      </div>
    </div>
  );
}

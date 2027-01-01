"use client";

import { usePrivy, useWallets } from "@privy-io/react-auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { encodeFunctionData, erc20Abi, formatUnits, type Address, type Hex } from "viem";
import { alchemyPolicyId, chainId as appChainId } from "../../lib/chain";
import {
  assertNoUnresolvedPendingPayment,
  classifyGenerateResponse,
  clearPendingCoverPayment,
  isUserRejectedError,
  mergeRecoverablePendingPayment,
  readPendingCoverPayment,
  selectMatchingWalletForQuote,
  submitOrResumeSmartWalletCoverPayment,
  writeVerifiedPendingCoverPayment,
  type PendingCoverPayment,
  type SmartWalletCallsClient
} from "../../lib/mixtape-cover/client-flow";
import { resolveMixCoverDisplayUrl } from "../../lib/mixtape-cover/cover-url";
import type {
  CoverApiErrorPayload,
  CoverCommitResponse,
  CoverConfigResponse,
  CoverJobSummary,
  CoverQuoteResponse,
  PendingSubmittedQuote
} from "../../lib/mixtape-cover/types";
import { createAlchemySmartWalletClient } from "../../lib/smart-wallet";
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

function formatDisplayToken(wei: string, decimals: number): string {
  const full = formatToken(wei, decimals);
  const [whole, frac] = full.split(".");
  if (!frac) return whole;
  const trimmed = frac.slice(0, 6).replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}

function formatUsdFromMicros(micros: number): string {
  const dollars = micros / 1_000_000;
  return `$${dollars.toFixed(dollars < 0.01 ? 4 : 2)}`;
}

function resolveDisplayCover(uri?: string | null): string | null {
  const trimmed = uri?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/app/api/mixtape-cover/jobs/")) return trimmed;
  return resolveMixCoverDisplayUrl(trimmed);
}

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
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
  const [signedInWallet, setSignedInWallet] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [step, setStep] = useState<StudioStep>("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [activeJob, setActiveJob] = useState<CoverJobSummary | null>(null);
  const [recoverableJobs, setRecoverableJobs] = useState<CoverJobSummary[]>([]);
  const [pendingPayment, setPendingPayment] = useState<PendingCoverPayment | null>(null);
  const [appliedGroveUri, setAppliedGroveUri] = useState<string>(currentCoverUrl ?? "");
  const actionLockRef = useRef(false);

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
      const data = await readJson<{
        walletAddress?: string;
        jobs?: CoverJobSummary[];
        pendingQuotes?: PendingSubmittedQuote[];
      }>(response);
      const jobs = Array.isArray(data.jobs) ? data.jobs : [];
      const pendingQuotes = Array.isArray(data.pendingQuotes) ? data.pendingQuotes : [];
      const walletForRecovery = data.walletAddress || signedInWallet;
      if (data.walletAddress) {
        setSignedInWallet(data.walletAddress);
      }
      setRecoverableJobs(jobs);

      const storage = browserStorage();
      const localPending = walletForRecovery
        ? readPendingCoverPayment(storage, walletForRecovery)
        : null;
      const reconciledPending = mergeRecoverablePendingPayment({
        localPending,
        serverPendingQuotes: pendingQuotes,
        existingJobs: jobs
      });
      setPendingPayment(reconciledPending);
      if (walletForRecovery && localPending && !reconciledPending) {
        clearPendingCoverPayment(storage, walletForRecovery);
      }
      if (reconciledPending?.prompt) {
        setPrompt((current) => current || reconciledPending.prompt);
      }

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
      if (signedInWallet) {
        const localPending = readPendingCoverPayment(browserStorage(), signedInWallet);
        if (localPending) setPendingPayment(localPending);
      }
    }
  }, [authHeaders, authenticated, signedInWallet]);

  const loadConfig = useCallback(async () => {
    try {
      const headers = authenticated ? await authHeaders() : undefined;
      const response = await fetch(`${API_BASE}/config`, {
        method: "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store"
      });
      const data = await readJson<CoverConfigResponse>(response);
      setConfig(data);
      setConfigError("");
    } catch {
      setConfigError("Could not load cover generator configuration.");
    }
  }, [authHeaders, authenticated]);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    void loadRecoverable();
  }, [loadRecoverable]);

  const getSmartWalletSigner = useCallback(() => {
    return (
      wallets.find((w) => w.walletClientType === "privy" || w.walletClientType === "privy-v2") ??
      wallets.find((w) => w.type === "ethereum") ??
      null
    );
  }, [wallets]);

  const submitGenerateForPayment = useCallback(
    async (payment: PendingCoverPayment, promptOverride?: string, titleOverride?: string) => {
      if (!payment.txHash) {
        setErrorMessage("Payment confirmation is still pending. Check pending payment shortly.");
        return;
      }
      const effectivePrompt = (promptOverride ?? payment.prompt).trim();
      if (effectivePrompt.length < 3) {
        setErrorMessage("Enter a cover prompt (at least 3 characters) to finish your paid cover.");
        return;
      }
      const effectiveTitle = (titleOverride ?? payment.title).trim();
      const updatedPayment: PendingCoverPayment = {
        ...payment,
        stage: "tx_submitted",
        prompt: effectivePrompt,
        title: effectiveTitle
      };
      setPendingPayment(updatedPayment);
      writeVerifiedPendingCoverPayment(browserStorage(), updatedPayment);

      const headers = await authHeaders();
      try {
        await fetch(`${API_BASE}/quote`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            quoteId: updatedPayment.quoteId,
            txHash: updatedPayment.txHash,
            prompt: effectivePrompt,
            title: effectiveTitle
          })
        });
      } catch {
        // localStorage remains the verified fallback until the server is reachable.
      }

      setStep("confirming_tx");
      setStatusMessage(
        `Waiting for confirmation on ${config?.chainName || "Base Sepolia"}…`
      );

      let generateRes: Response | null = null;
      let generateData: (Partial<CoverApiErrorPayload> & { job?: CoverJobSummary }) | null = null;

      for (let attempt = 0; attempt < 15; attempt++) {
        generateRes = await fetch(`${API_BASE}/generate`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            quoteId: updatedPayment.quoteId,
            txHash: updatedPayment.txHash,
            prompt: effectivePrompt,
            title: effectiveTitle
          })
        });
        generateData = await readJson<Partial<CoverApiErrorPayload> & { job?: CoverJobSummary }>(
          generateRes
        );
        if (generateRes.status === 202) {
          setStatusMessage(
            generateData.error ||
              `Waiting for confirmations on ${config?.chainName || "Base Sepolia"}…`
          );
          await new Promise((resolve) => setTimeout(resolve, 2500));
          continue;
        }
        break;
      }

      if (!generateRes || !generateData) {
        setStatusMessage("");
        setErrorMessage(
          "Could not reach cover generation endpoint. Do not pay again — click Check pending payment shortly."
        );
        return;
      }

      const outcome = classifyGenerateResponse(generateRes.status, generateData);
      if (outcome.clearPending) {
        clearPendingCoverPayment(browserStorage(), updatedPayment.walletAddress);
        setPendingPayment(null);
      }

      if (outcome.kind === "succeeded") {
        setActiveJob(outcome.job);
        setErrorMessage("");
        setStatusMessage("Cover ready! Preview it above and click Use This Cover.");
        await Promise.all([loadRecoverable(), loadConfig()]);
        return;
      }

      if (outcome.kind === "pending_confirmation") {
        if (outcome.job) setActiveJob(outcome.job);
        setStatusMessage(outcome.message);
        setErrorMessage("");
        return;
      }

      if (outcome.kind === "retryable_failure") {
        setActiveJob(outcome.job);
        setStatusMessage("");
        setErrorMessage(outcome.message);
        await loadRecoverable();
        return;
      }

      setStatusMessage("");
      setErrorMessage(outcome.message);
    },
    [authHeaders, config?.chainName, loadConfig, loadRecoverable]
  );

  const resumePendingCalls = useCallback(
    async (payment: PendingCoverPayment) => {
      if (!payment.callsId) return;
      const signer = getSmartWalletSigner();
      if (!signer || appChainId !== payment.chainId) {
        throw new Error(
          `Reconnect wallet ${payment.walletAddress} on ${config?.chainName || "Base Sepolia"} to check your pending transaction.`
        );
      }
      setStep("confirming_tx");
      setStatusMessage(
        `Checking pending smart wallet transfer on ${config?.chainName || "Base Sepolia"}…`
      );
      const smartClient = (await createAlchemySmartWalletClient(signer, {
        accessToken: await getAccessToken().catch(() => null)
      })) as unknown as SmartWalletCallsClient;

      const result = await submitOrResumeSmartWalletCoverPayment({
        client: smartClient,
        storage: browserStorage(),
        walletAddress: payment.walletAddress,
        existingPending: payment,
        onPendingChange: setPendingPayment
      });

      if (result.outcome === "failed") {
        setStatusMessage("");
        setErrorMessage(result.message);
        return;
      }
      if (result.outcome === "calls_pending") {
        setStatusMessage(result.message);
        setErrorMessage("");
        return;
      }
      await submitGenerateForPayment(result.pending, prompt, title);
    },
    [config?.chainName, getAccessToken, getSmartWalletSigner, prompt, submitGenerateForPayment, title]
  );

  const handleCheckPending = useCallback(async () => {
    if (actionLockRef.current || !pendingPayment) return;
    actionLockRef.current = true;
    setErrorMessage("");
    try {
      if (pendingPayment.stage === "calls_submitted" && pendingPayment.callsId) {
        await resumePendingCalls(pendingPayment);
      } else if (pendingPayment.stage === "tx_submitted" && pendingPayment.txHash) {
        setStep("confirming_tx");
        await submitGenerateForPayment(pendingPayment, prompt, title);
      } else {
        setStatusMessage("");
        setErrorMessage(
          "Previous wallet prompt was interrupted before a transaction ID returned. Check your wallet history before discarding this quote."
        );
      }
    } catch (error) {
      setStatusMessage("");
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Could not check pending payment right now. Do not pay again."
      );
    } finally {
      setStep("idle");
      actionLockRef.current = false;
    }
  }, [pendingPayment, prompt, resumePendingCalls, submitGenerateForPayment, title]);

  const handleDiscardInterruptedInitiation = useCallback(() => {
    if (actionLockRef.current || !pendingPayment || pendingPayment.stage !== "initiating") {
      return;
    }
    clearPendingCoverPayment(browserStorage(), pendingPayment.walletAddress);
    setPendingPayment(null);
    setStatusMessage("");
    setErrorMessage("");
  }, [pendingPayment]);

  const handleGenerate = useCallback(async () => {
    if (actionLockRef.current) return;
    if (!authenticated) {
      login();
      return;
    }
    if (pendingPayment) {
      await handleCheckPending();
      return;
    }

    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length < 3) {
      setErrorMessage("Describe the cover you want to generate (at least 3 characters).");
      return;
    }
    if (!config?.enabled || (!config.generatePriceWei && !config.priceUsdcMicros)) {
      setErrorMessage(config?.reason || "Cover generation is currently unavailable.");
      return;
    }

    actionLockRef.current = true;
    setErrorMessage("");
    setStatusMessage("Requesting payment quote…");
    setStep("quoting");

    try {
      const storage = browserStorage();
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

      setSignedInWallet(quoteData.walletAddress);
      // Cross-tab double-pay guard before touching the wallet.
      assertNoUnresolvedPendingPayment(storage, quoteData.walletAddress);

      if (BigInt(quoteData.balanceWei) < BigInt(quoteData.amountWei)) {
        const needed = formatToken(quoteData.amountWei, config.tokenDecimals);
        const have = formatToken(quoteData.balanceWei, config.tokenDecimals);
        throw new Error(
          `Insufficient ${config.tokenSymbol} on ${config.chainName}. Need ${needed}, have ${have}.`
        );
      }

      const callData = encodeFunctionData({
        abi: erc20Abi,
        functionName: "transfer",
        args: [quoteData.treasuryAddress as Address, BigInt(quoteData.amountWei)]
      });

      const directWallet = selectMatchingWalletForQuote(wallets, quoteData.walletAddress);
      if (directWallet) {
        if (typeof directWallet.switchChain === "function") {
          await directWallet.switchChain(quoteData.chainId);
        }
        const provider = await directWallet.getEthereumProvider();
        const accounts = (await provider
          .request({ method: "eth_accounts" })
          .catch(() => [])) as string[];
        if (
          Array.isArray(accounts) &&
          accounts.length > 0 &&
          accounts[0]!.toLowerCase() !== quoteData.walletAddress.toLowerCase()
        ) {
          throw new Error(
            `Wallet switched to ${accounts[0]}. Switch back to ${quoteData.walletAddress} before paying CRTVAI.`
          );
        }
        if (Date.now() >= quoteData.expiresAtSec * 1000) {
          throw new Error("Price quote expired before payment. Request a fresh quote.");
        }

        const initiatingPending: PendingCoverPayment = {
          stage: "initiating",
          quoteId: quoteData.quoteId,
          chainId: quoteData.chainId,
          walletAddress: quoteData.walletAddress,
          amountWei: quoteData.amountWei,
          prompt: trimmedPrompt,
          title: title.trim(),
          createdAtMs: Date.now(),
          expiresAtSec: quoteData.expiresAtSec
        };
        // Persist & verify BEFORE prompting the wallet transfer.
        writeVerifiedPendingCoverPayment(storage, initiatingPending);
        setPendingPayment(initiatingPending);

        setStep("awaiting_wallet");
        setStatusMessage(
          `Confirm ${formatToken(quoteData.amountWei, config.tokenDecimals)} ${config.tokenSymbol} transfer in your wallet…`
        );

        let txHash: Hex;
        try {
          txHash = (await provider.request({
            method: "eth_sendTransaction",
            params: [
              {
                from: quoteData.walletAddress,
                to: quoteData.tokenAddress,
                data: callData
              }
            ]
          })) as Hex;
        } catch (error) {
          if (isUserRejectedError(error)) {
            clearPendingCoverPayment(storage, quoteData.walletAddress);
            setPendingPayment(null);
          }
          throw error;
        }

        if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
          throw new Error(
            "Wallet did not return a valid transaction hash. Check your wallet history before retrying."
          );
        }

        const submittedPending: PendingCoverPayment = {
          ...initiatingPending,
          stage: "tx_submitted",
          txHash
        };
        writeVerifiedPendingCoverPayment(storage, submittedPending);
        setPendingPayment(submittedPending);
        await submitGenerateForPayment(submittedPending, trimmedPrompt, title.trim());
        return;
      }

      // Smart Wallet path reusing PlaylistCheckout's pre-hash callsId persistence pattern.
      const signer = getSmartWalletSigner();
      if (signer && appChainId === quoteData.chainId) {
        setStep("awaiting_wallet");
        setStatusMessage(
          `Confirm ${formatToken(quoteData.amountWei, config.tokenDecimals)} ${config.tokenSymbol} transfer in your wallet…`
        );
        const accessToken = await getAccessToken().catch(() => null);
        const smartClient = (await createAlchemySmartWalletClient(signer, {
          accessToken
        })) as unknown as SmartWalletCallsClient;

        const result = await submitOrResumeSmartWalletCoverPayment({
          client: smartClient,
          createFallbackClient: async () =>
            (await createAlchemySmartWalletClient(signer, {
              accessToken,
              usePaymaster: false
            })) as unknown as SmartWalletCallsClient,
          storage,
          walletAddress: quoteData.walletAddress,
          paymasterPolicyId: alchemyPolicyId,
          quote: quoteData,
          callData,
          prompt: trimmedPrompt,
          title: title.trim(),
          onPendingChange: setPendingPayment
        });

        if (result.outcome === "failed") {
          setStatusMessage("");
          setErrorMessage(result.message);
          return;
        }
        if (result.outcome === "calls_pending") {
          setStatusMessage(result.message);
          setErrorMessage("");
          return;
        }
        await submitGenerateForPayment(result.pending, trimmedPrompt, title.trim());
        return;
      }

      throw new Error(
        `Quoted wallet ${quoteData.walletAddress} is not connected. Reconnect or switch to your signed-in wallet before paying CRTVAI.`
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Could not generate cover.");
      setStatusMessage("");
    } finally {
      setStep("idle");
      actionLockRef.current = false;
    }
  }, [
    authHeaders,
    authenticated,
    config,
    getAccessToken,
    getSmartWalletSigner,
    handleCheckPending,
    login,
    pendingPayment,
    prompt,
    submitGenerateForPayment,
    title,
    wallets
  ]);

  const handleRetryFree = useCallback(
    async (job: CoverJobSummary) => {
      if (actionLockRef.current) return;
      actionLockRef.current = true;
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
        const data = await readJson<Partial<CoverApiErrorPayload> & { job?: CoverJobSummary }>(
          response
        );
        if (data.job) {
          setActiveJob(data.job);
        }
        if (!response.ok || data.job?.status !== "succeeded") {
          throw new Error(data.error || "Retry failed. Please keep your receipt for support.");
        }
        setStatusMessage("Cover ready! Click Use This Cover to save it to Lens Grove.");
        await loadRecoverable();
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : "Could not retry cover job.");
        setStatusMessage("");
      } finally {
        setStep("idle");
        actionLockRef.current = false;
      }
    },
    [authHeaders, loadRecoverable, prompt, title]
  );

  const handleUseThisCover = useCallback(async () => {
    if (!activeJob || activeJob.status !== "succeeded" || actionLockRef.current) return;
    actionLockRef.current = true;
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
      await Promise.all([loadRecoverable(), loadConfig()]);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Could not save cover.");
      setStatusMessage("");
    } finally {
      setStep("idle");
      actionLockRef.current = false;
    }
  }, [activeJob, authHeaders, loadConfig, loadRecoverable, onUseCover]);

  const usdLabel =
    config?.pricingMode === "dynamic_usdc" && config.priceUsdcMicros
      ? formatUsdFromMicros(config.priceUsdcMicros)
      : null;

  const priceLabel = usdLabel
    ? config?.generatePriceWei
      ? `${usdLabel} (~${formatDisplayToken(config.generatePriceWei, config.tokenDecimals)} ${config.tokenSymbol})`
      : `${usdLabel} in ${config?.tokenSymbol || "CRTVAI"}`
    : config?.generatePriceWei
      ? `${formatToken(config.generatePriceWei, config.tokenDecimals)} ${config.tokenSymbol}`
      : null;

  const generateCtaLabel = usdLabel
    ? `Generate Cover (${usdLabel} in ${config?.tokenSymbol || "CRTVAI"})`
    : priceLabel
      ? `Generate Cover (${priceLabel})`
      : "Generate Cover";

  const pilotCapReached =
    config?.pilotRemainingPaidJobs === 0 && !pendingPayment;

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
            {config.pilotMode ? (
              <span>
                {" "}· Private pilot
                {typeof config.pilotRemainingPaidJobs === "number"
                  ? ` (${config.pilotRemainingPaidJobs} paid left)`
                  : ""}
              </span>
            ) : !config.mainnetEnabled ? (
              <span> · Mainnet disabled</span>
            ) : null}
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

        {pendingPayment ? (
          <div className="mt-cover-recovery" role="status">
            {pendingPayment.stage === "tx_submitted" && pendingPayment.txHash ? (
              <p>
                <strong>Pending {config?.tokenSymbol || "CRTVAI"} payment found.</strong>{" "}
                Do not pay again. Finish confirming tx{" "}
                <code>{pendingPayment.txHash.slice(0, 10)}…{pendingPayment.txHash.slice(-6)}</code>{" "}
                at no extra cost.
              </p>
            ) : pendingPayment.stage === "calls_submitted" && pendingPayment.callsId ? (
              <p>
                <strong>Pending smart wallet submission found.</strong>{" "}
                Do not pay again. Resume confirming submission{" "}
                <code>{pendingPayment.callsId.slice(0, 10)}…{pendingPayment.callsId.slice(-6)}</code>{" "}
                at no extra cost.
              </p>
            ) : (
              <p>
                <strong>Interrupted payment prompt found.</strong>{" "}
                A wallet prompt started for quote{" "}
                <code>{pendingPayment.quoteId.slice(0, 8)}…</code> before confirmation returned.
                Check your wallet history before discarding it.
              </p>
            )}
            {pendingPayment.stage === "initiating" ? (
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={handleDiscardInterruptedInitiation}
              >
                I did not confirm — discard quote
              </button>
            ) : (
              <button
                type="button"
                className="secondary-button"
                disabled={busy}
                onClick={() => void handleCheckPending()}
              >
                Check pending payment (0 {config?.tokenSymbol || "CRTVAI"})
              </button>
            )}
          </div>
        ) : null}

        {!pendingPayment && retryableJob ? (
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
          ) : pendingPayment ? (
            <button
              type="button"
              className="mt-primary"
              disabled={busy || pendingPayment.stage === "initiating"}
              onClick={() => void handleCheckPending()}
            >
              {busy
                ? loadingLabel
                : pendingPayment.stage === "initiating"
                  ? "Resolve interrupted quote above"
                  : `Check pending payment (0 ${config?.tokenSymbol || "CRTVAI"})`}
            </button>
          ) : (
            <button
              type="button"
              className="mt-primary"
              disabled={busy || !config?.enabled || pilotCapReached || prompt.trim().length < 3}
              onClick={() => void handleGenerate()}
            >
              {busy && step !== "committing"
                ? loadingLabel
                : pilotCapReached
                  ? "Pilot limit reached (recover free)"
                  : generateCtaLabel}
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

"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { usePrivy, useWallets } from "@privy-io/react-auth";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { chain, getAlchemyRpcUrl } from "../../lib/chain";
import {
  buildClaimWinningsCall,
  buildSubmitAnswerCalls,
  buildWithdrawCall,
  decodeAnswerLabel,
  encodeAnswerBytes32,
  formatUsdcUnits,
  formatUtcDeadline,
  getRealityMarketLifecycle,
  minBondRequired,
  parseUsdcInput,
  REALITY_ERC20_ABI,
  REALITY_USDC_ADDRESS,
  type AnswerHistoryEntry,
  type PredictionMarketSummary,
} from "../../lib/reality-predictions";
import { resolveSmartAccountAddress, sendSmartWalletCalls } from "../../lib/smart-wallet";
import SignInButton from "./SignInButton";
import { MixtapeMark } from "./MixtapeIcons";

type Props = {
  initialMarket: PredictionMarketSummary;
  initialAnswers: AnswerHistoryEntry[];
  initialHistoryComplete: boolean;
  initialCreator: { address: string } | null;
};

export default function PredictionDetailClient({
  initialMarket,
  initialAnswers,
  initialHistoryComplete,
  initialCreator,
}: Props) {
  const { authenticated, login, getAccessToken } = usePrivy();
  const { wallets } = useWallets();

  const [market, setMarket] = useState<PredictionMarketSummary>(initialMarket);
  const [historyComplete, setHistoryComplete] = useState(initialHistoryComplete);
  const [answers, setAnswers] = useState<AnswerHistoryEntry[]>(initialAnswers);
  const [selectedAnswer, setSelectedAnswer] = useState(
    initialMarket.type === "bool" ? "true" : "0",
  );
  const requiredMin = useMemo(
    () => minBondRequired(BigInt(market.minBond || "0"), BigInt(market.leadingBond || "0")),
    [market.minBond, market.leadingBond],
  );
  const [bondUsdc, setBondUsdc] = useState(() => formatUsdcUnits(requiredMin));
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [realityCredit, setRealityCredit] = useState<bigint>(BigInt(0));

  const signerWallet = useMemo(() => {
    const active = wallets.find((w) => w.type === "ethereum" && w.address);
    const embedded = wallets.find(
      (w) =>
        w.type === "ethereum" &&
        (w.walletClientType === "privy" || w.walletClientType === "privy-v2"),
    );
    return embedded ?? active ?? null;
  }, [wallets]);

  const publicClient = useMemo(
    () =>
      createPublicClient({
        chain,
        transport: http(getAlchemyRpcUrl()),
      }),
    [],
  );

  useEffect(() => {
    setBondUsdc(formatUsdcUnits(requiredMin));
  }, [requiredMin]);

  const refreshDetail = useCallback(async () => {
    setHistoryComplete(false);
    const res = await fetch(`/app/api/predictions/${market.id}`, { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as {
        market?: PredictionMarketSummary;
        answers?: AnswerHistoryEntry[];
        historyComplete?: boolean;
      };
      if (data.market) setMarket(data.market);
      if (Array.isArray(data.answers)) setAnswers(data.answers);
      setHistoryComplete(data.historyComplete === true);
    }
  }, [market.id]);

  const refreshCredit = useCallback(async () => {
    if (!authenticated || !signerWallet) {
      setRealityCredit(BigInt(0));
      return;
    }
    try {
      const accessToken = await getAccessToken().catch(() => null);
      const addr =
        (await resolveSmartAccountAddress(signerWallet, { accessToken }).catch(() => null)) ||
        signerWallet.address;
      const balance = (await publicClient.readContract({
        address: REALITY_USDC_ADDRESS,
        abi: REALITY_ERC20_ABI,
        functionName: "balanceOf",
        args: [addr as Address],
      })) as bigint;
      setRealityCredit(balance);
    } catch {
      setRealityCredit(BigInt(0));
    }
  }, [authenticated, signerWallet, getAccessToken, publicClient]);

  useEffect(() => {
    void refreshCredit();
  }, [refreshCredit]);

  async function handleSubmitAnswer(event: FormEvent) {
    event.preventDefault();
    setErrorMessage("");
    setStatusMessage("");

    if (!authenticated || !signerWallet) {
      login();
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const liveLifecycle = getRealityMarketLifecycle({
      openingTs: market.openingTs,
      finalizeTs: market.finalizeTs,
      isPendingArbitration: market.isPendingArbitration,
      isFinalized: market.isFinalized,
      nowSec,
    });
    if (liveLifecycle.isScheduled) {
      setErrorMessage(`Answers open on ${formatUtcDeadline(market.openingTs)}.`);
      return;
    }
    if (!liveLifecycle.canSubmitAnswer) {
      setErrorMessage("This market is no longer accepting answers.");
      return;
    }

    try {
      const bond = parseUsdcInput(bondUsdc);
      if (bond < requiredMin) {
        setErrorMessage(`Bond must be at least ${formatUsdcUnits(requiredMin)} USDC.`);
        return;
      }

      const answerHex = encodeAnswerBytes32(market.type, selectedAnswer);
      const leadingBond = BigInt(market.leadingBond || "0");
      if (leadingBond > BigInt(0) && answerHex.toLowerCase() === market.bestAnswer.toLowerCase()) {
        setErrorMessage("That answer is already leading. Pick a different outcome to challenge.");
        return;
      }

      setBusy(true);
      const accessToken = await getAccessToken().catch(() => null);
      const smartAddress =
        (await resolveSmartAccountAddress(signerWallet, { accessToken })) ||
        signerWallet.address;

      const calls = await buildSubmitAnswerCalls(publicClient, smartAddress as Address, {
        questionId: market.id,
        answer: answerHex,
        maxPrevious: leadingBond,
        bond,
      });

      const tx = await sendSmartWalletCalls(signerWallet, calls, { accessToken });
      setStatusMessage(
        tx.transactionHash
          ? `Answer bonded on Base (${tx.transactionHash.slice(0, 10)}…).`
          : "Answer bonded on Base!",
      );
      await Promise.all([refreshDetail(), refreshCredit()]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to submit answer.");
    } finally {
      setBusy(false);
    }
  }

  async function handleClaimWinnings() {
    if (!historyComplete || answers.length === 0) {
      setErrorMessage("Complete answer history is unavailable; refresh before claiming.");
      return;
    }
    if (!authenticated || !signerWallet) {
      login();
      return;
    }
    setErrorMessage("");
    setStatusMessage("");
    setBusy(true);
    try {
      const accessToken = await getAccessToken().catch(() => null);
      const call = buildClaimWinningsCall(market.id, answers);
      await sendSmartWalletCalls(signerWallet, [call], { accessToken });
      setStatusMessage("Winnings claimed to your Reality.eth USDC balance. Click Withdraw to transfer to your wallet.");
      await Promise.all([refreshDetail(), refreshCredit()]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not claim winnings.");
    } finally {
      setBusy(false);
    }
  }

  async function handleWithdraw() {
    if (!authenticated || !signerWallet) {
      login();
      return;
    }
    setErrorMessage("");
    setStatusMessage("");
    setBusy(true);
    try {
      const accessToken = await getAccessToken().catch(() => null);
      await sendSmartWalletCalls(signerWallet, [buildWithdrawCall()], { accessToken });
      setStatusMessage("USDC withdrawn from Reality.eth to your smart wallet.");
      await refreshCredit();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not withdraw USDC.");
    } finally {
      setBusy(false);
    }
  }

  const lifecycle = getRealityMarketLifecycle({
    openingTs: market.openingTs,
    finalizeTs: market.finalizeTs,
    isPendingArbitration: market.isPendingArbitration,
    isFinalized: market.isFinalized,
  });

  const statusBadgeLabel =
    lifecycle.phase === "arbitration"
      ? "In Kleros Arbitration"
      : lifecycle.phase === "finalized"
        ? "Finalized"
        : lifecycle.phase === "scheduled"
          ? "Awaiting Outcome"
          : lifecycle.phase === "finalizing"
            ? "Active Challenge"
            : "Open for Answers";

  return (
    <main id="mixtape-ui" className="mixtape-ui">
      <div className="mt-page mt-predict-page">
        <header className="mt-header">
          <Link href="/" className="mt-brand" aria-label="Creative Mixtape home">
            <MixtapeMark />
            <span>MIXTAPE</span>
          </Link>
          <nav className="mt-header-nav" aria-label="Prediction detail navigation">
            <Link href="/predict" className="mt-predict-nav-link">
              ← All predictions
            </Link>
            <div className="mt-auth">
              <SignInButton initialCreator={initialCreator} />
            </div>
          </nav>
        </header>

        <article className="mt-predict-card mt-predict-detail">
          <div className="mt-predict-card-top">
            <span className="mt-predict-pill">{market.category}</span>
            <span
              className={`mt-predict-status${
                lifecycle.isFinalized
                  ? " is-finalized"
                  : lifecycle.isPendingArbitration
                    ? " is-disputed"
                    : ""
              }`}
            >
              {statusBadgeLabel}
            </span>
          </div>

          <h1>{market.title}</h1>

          <dl className="mt-predict-stats mt-predict-detail-stats">
            <div>
              <dt>Minimum bond</dt>
              <dd>{formatUsdcUnits(market.minBond || "0")} USDC</dd>
            </div>
            <div>
              <dt>Current leading answer</dt>
              <dd>{market.leadingLabel || "Unanswered"}</dd>
            </div>
            <div>
              <dt>Current bond</dt>
              <dd>{formatUsdcUnits(market.leadingBond || "0")} USDC</dd>
            </div>
            <div>
              <dt>Challenge period</dt>
              <dd>{Math.round(market.timeout / 3600)} hours (resets per answer)</dd>
            </div>
            {market.openingTs > 0 ? (
              <div>
                <dt>
                  {lifecycle.isScheduled ? "Opens for answers" : "Opened for answers"}
                </dt>
                <dd>{formatUtcDeadline(market.openingTs)}</dd>
              </div>
            ) : null}
            {market.finalizeTs > 0 ? (
              <div>
                <dt>{lifecycle.isFinalized ? "Finalized at" : "Finalizes at"}</dt>
                <dd>{formatUtcDeadline(market.finalizeTs)}</dd>
              </div>
            ) : null}
          </dl>

          <div className="mt-predict-success-links">
            <a
              href={market.realityUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="secondary-button"
            >
              Verify on Reality.eth (Base USDC) ↗
            </a>
            <a
              href={market.creativeTvUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="secondary-button"
            >
              View on Creative TV ↗
            </a>
          </div>
        </article>

        {lifecycle.isScheduled ? (
          <section className="mt-predict-card" aria-label="Answers not open yet">
            <h2>Answers Not Open Yet</h2>
            <p className="mt-predict-note">
              Answers open once the market deadline passes on{" "}
              <strong>{formatUtcDeadline(market.openingTs)}</strong>.
            </p>
          </section>
        ) : lifecycle.canSubmitAnswer ? (
          <section className="mt-predict-card" aria-label="Submit USDC prediction">
            <h2>{market.leadingLabel ? "Challenge Current Answer" : "Submit First Answer"}</h2>
            <form className="mt-predict-form" onSubmit={(e) => void handleSubmitAnswer(e)}>
              <div className="mt-predict-outcomes" role="radiogroup" aria-label="Select answer">
                {market.type === "bool" ? (
                  <>
                    <label className="mt-predict-radio">
                      <input
                        type="radio"
                        name="answer"
                        value="true"
                        checked={selectedAnswer === "true"}
                        onChange={(e) => setSelectedAnswer(e.target.value)}
                      />
                      <span>Yes</span>
                    </label>
                    <label className="mt-predict-radio">
                      <input
                        type="radio"
                        name="answer"
                        value="false"
                        checked={selectedAnswer === "false"}
                        onChange={(e) => setSelectedAnswer(e.target.value)}
                      />
                      <span>No</span>
                    </label>
                  </>
                ) : (
                  market.outcomes.map((outcome, idx) => (
                    <label key={outcome} className="mt-predict-radio">
                      <input
                        type="radio"
                        name="answer"
                        value={String(idx)}
                        checked={selectedAnswer === String(idx)}
                        onChange={(e) => setSelectedAnswer(e.target.value)}
                      />
                      <span>{outcome}</span>
                    </label>
                  ))
                )}
              </div>

              <label className="modal-field">
                <span>Bond amount (USDC — minimum {formatUsdcUnits(requiredMin)} USDC)</span>
                <input
                  type="number"
                  min={formatUsdcUnits(requiredMin)}
                  step="0.000001"
                  value={bondUsdc}
                  onChange={(e) => setBondUsdc(e.target.value)}
                />
              </label>

              <p className="mt-predict-note">
                Your Reality.eth USDC credit ({formatUsdcUnits(realityCredit)} USDC) is applied
                first; any shortfall is approved and bonded in a single smart-wallet transaction.
              </p>

              {errorMessage ? (
                <p className="mt-error" role="alert">
                  {errorMessage}
                </p>
              ) : null}
              {statusMessage ? (
                <p className="mt-note" role="status">
                  {statusMessage}
                </p>
              ) : null}

              <button
                type="submit"
                className="mt-primary"
                disabled={busy || !lifecycle.canSubmitAnswer}
              >
                {busy
                  ? "Submitting on Base…"
                  : authenticated
                    ? `Bond ${bondUsdc} USDC`
                    : "Sign in to Predict"}
              </button>
            </form>
          </section>
        ) : (
          <section className="mt-predict-card" aria-label="Claim winnings">
            <h2>{market.isPendingArbitration ? "Awaiting Kleros Ruling" : "Market Finalized"}</h2>
            <p className="mt-predict-note">
              {market.isPendingArbitration
                ? "Arbitration has been requested on Base (~5 days via official Base bridge to Kleros Court on Ethereum Mainnet)."
                : `Final answer: ${market.leadingLabel || "Resolved"}. Winners can claim bonds & bounty and withdraw USDC.`}
            </p>
            {errorMessage ? (
              <p className="mt-error" role="alert">
                {errorMessage}
              </p>
            ) : null}
            {statusMessage ? (
              <p className="mt-note" role="status">
                {statusMessage}
              </p>
            ) : null}
            <div className="mt-predict-success-links">
              {market.isFinalized && historyComplete && answers.length > 0 ? (
                <button
                  type="button"
                  className="mt-primary"
                  disabled={busy}
                  onClick={() => void handleClaimWinnings()}
                >
                  {busy ? "Working…" : "Claim Winnings"}
                </button>
              ) : null}
              {realityCredit > BigInt(0) ? (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => void handleWithdraw()}
                >
                  Withdraw {formatUsdcUnits(realityCredit)} USDC
                </button>
              ) : null}
            </div>
          </section>
        )}

        <section className="mt-predict-card" aria-label="Answer history">
          <h2>Answer History ({answers.length})</h2>
          {!historyComplete ? (
            <p className="mt-predict-note" role="status">Complete answer history unavailable. Refresh to try again.</p>
          ) : answers.length === 0 ? (
            <p className="mt-predict-note">No answers bonded yet.</p>
          ) : (
            <ul className="mt-predict-history">
              {[...answers].reverse().map((entry) => (
                <li key={entry.historyHash}>
                  <strong>
                    {decodeAnswerLabel(entry.answer, market.type, market.outcomes)}
                  </strong>
                  <span>{formatUsdcUnits(entry.bond)} USDC</span>
                  <small>
                    {entry.user.slice(0, 6)}…{entry.user.slice(-4)}
                    {entry.ts ? ` · ${new Date(entry.ts * 1000).toLocaleString()}` : ""}
                  </small>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </main>
  );
}

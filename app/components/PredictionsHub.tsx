"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useMemo, useState } from "react";
import { usePrivy, useWallets } from "@privy-io/react-auth";
import {
  createPublicClient,
  decodeEventLog,
  http,
  type Address,
  type Hex,
} from "viem";
import { chain, getAlchemyRpcUrl } from "../../lib/chain";
import {
  buildCreateQuestionCalls,
  buildCreativeTvQuestionUrl,
  buildRealityDappQuestionUrl,
  CHALLENGE_TIMEOUT_OPTIONS,
  DEFAULT_CHALLENGE_TIMEOUT_SECONDS,
  encodeRealityQuestionText,
  formatSelfContainedQuestionText,
  formatUsdcUnits,
  formatUtcDeadline,
  getRealityMarketLifecycle,
  getRealityUsdcArbitrator,
  normalizeReferenceUrl,
  parseUsdcInput,
  PREDICTION_CATEGORIES,
  REALITY_ERC20_ABI,
  REALITY_USDC_ADDRESS,
  USDC_BOND_TIERS,
  type PredictionMarketSummary,
  type PredictionQuestionType,
  type UsdcBondTierId,
} from "../../lib/reality-predictions";
import { resolveSmartAccountAddress, sendSmartWalletCalls } from "../../lib/smart-wallet";
import SignInButton from "./SignInButton";
import { MixtapeMark } from "./MixtapeIcons";

type Props = {
  initialMarkets: PredictionMarketSummary[];
  initialMarketsAvailable: boolean;
  initialCreator: { address: string } | null;
};

const QUICK_PRESETS = [
  {
    label: "Kleros USDC Test Question",
    title: "Will Creative Platform confirm this Base USDC Reality.eth test market with Kleros?",
    category: "creative tv",
    tier: "casual" as UsdcBondTierId,
    timeout: 86_400,
  },
  {
    label: "Mixtape Discovery",
    title: "Will this week's featured Mixtape reach 10+ community tracks?",
    category: "mixtape",
    tier: "casual" as UsdcBondTierId,
    timeout: 86_400,
  },
  {
    label: "Creator Challenge",
    title: "Will the winning Songchain track earn at least 100 USDC in community tips?",
    category: "songchain",
    tier: "creator" as UsdcBondTierId,
    timeout: 259_200,
  },
];

function defaultDeadlineLocalInput(hoursAhead = 4): string {
  const target = new Date(Date.now() + hoursAhead * 3_600 * 1000);
  target.setSeconds(0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(target.getHours())}:${pad(target.getMinutes())}`;
}

export default function PredictionsHub({ initialMarkets, initialMarketsAvailable, initialCreator }: Props) {
  const router = useRouter();
  const { authenticated, login, getAccessToken } = usePrivy();
  const { wallets } = useWallets();

  const [markets, setMarkets] = useState<PredictionMarketSummary[]>(initialMarkets);
  const [marketsAvailable, setMarketsAvailable] = useState(initialMarketsAvailable);
  const [refreshing, setRefreshing] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [jumpId, setJumpId] = useState("");
  const [createOpen, setCreateOpen] = useState(false);

  // Create form state
  const [title, setTitle] = useState("");
  const [referenceUrl, setReferenceUrl] = useState("");
  const [deadlineLocal, setDeadlineLocal] = useState<string>(() => defaultDeadlineLocalInput(4));
  const [questionType, setQuestionType] = useState<PredictionQuestionType>("bool");
  const [outcomesText, setOutcomesText] = useState("Option A\nOption B");
  const [category, setCategory] = useState<string>("mixtape");
  const [timeoutSeconds, setTimeoutSeconds] = useState<number>(DEFAULT_CHALLENGE_TIMEOUT_SECONDS);
  const [bondTier, setBondTier] = useState<UsdcBondTierId | "custom">("casual");
  const [minBondUsdc, setMinBondUsdc] = useState("1");
  const [bountyUsdc, setBountyUsdc] = useState("0");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [createdResult, setCreatedResult] = useState<{
    questionId: string | null;
    txHash: string | null;
    title: string;
  } | null>(null);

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

  const arbitratorAddress = useMemo(() => {
    try {
      return getRealityUsdcArbitrator();
    } catch {
      return null;
    }
  }, []);

  const filteredMarkets = useMemo(() => {
    return markets.filter((m) => {
      if (categoryFilter !== "all" && m.category.toLowerCase() !== categoryFilter) {
        return false;
      }
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        const hay = `${m.title} ${m.category} ${m.outcomes.join(" ")} ${m.id}`.toLowerCase();
        return hay.includes(q);
      }
      return true;
    });
  }, [markets, categoryFilter, search]);

  async function refreshMarkets() {
    setRefreshing(true);
    try {
      const res = await fetch("/app/api/predictions?limit=40", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as { markets?: PredictionMarketSummary[] };
        if (Array.isArray(data.markets)) { setMarkets(data.markets); setMarketsAvailable(true); }
      } else {
        setMarketsAvailable(false);
      }
    } catch {
      setMarketsAvailable(false);
    } finally {
      setRefreshing(false);
    }
  }

  function handleJump(event: FormEvent) {
    event.preventDefault();
    const clean = jumpId.trim();
    if (/^0x[a-fA-F0-9]{64}$/.test(clean)) {
      router.push(`/predict/${clean}`);
    }
  }

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    setFormError("");
    setCreatedResult(null);

    if (!authenticated || !signerWallet) {
      login();
      return;
    }

    try {
      const deadlineMs = deadlineLocal ? new Date(deadlineLocal).getTime() : NaN;
      const openingTs = Number.isFinite(deadlineMs) ? Math.floor(deadlineMs / 1000) : 0;
      const nowTs = Math.floor(Date.now() / 1000);
      if (openingTs <= nowTs) {
        setFormError("Set a market deadline in the future. Answers open once that deadline passes.");
        return;
      }

      if (referenceUrl.trim() && !normalizeReferenceUrl(referenceUrl)) {
        setFormError("Reference URL must start with https:// or http://.");
        return;
      }

      const formattedTitle = formatSelfContainedQuestionText({
        title,
        sourceUrl: referenceUrl,
        deadlineUnixSeconds: openingTs,
      });

      const outcomes =
        questionType === "single-select"
          ? outcomesText
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean)
          : undefined;
      const { templateId, questionText } = encodeRealityQuestionText({
        type: questionType,
        title: formattedTitle,
        outcomes,
        category,
        language: "en",
      });
      const minBond = minBondUsdc.trim() ? parseUsdcInput(minBondUsdc) : BigInt(0);
      const bounty = bountyUsdc.trim() ? parseUsdcInput(bountyUsdc) : BigInt(0);

      setSubmitting(true);
      const accessToken = await getAccessToken().catch(() => null);
      const smartAddress =
        (await resolveSmartAccountAddress(signerWallet, { accessToken })) ||
        signerWallet.address;

      const { calls } = await buildCreateQuestionCalls(publicClient, smartAddress as Address, {
        templateId,
        questionText,
        timeout: timeoutSeconds,
        openingTs,
        nonce: BigInt(Date.now()),
        minBond,
        bounty,
      });

      const tx = await sendSmartWalletCalls(signerWallet, calls, { accessToken });

      let questionId: string | null = null;
      if (tx.transactionHash) {
        const receipt = await publicClient
          .waitForTransactionReceipt({ hash: tx.transactionHash })
          .catch(() => null);
        if (receipt) {
          for (const log of receipt.logs) {
            if (log.address.toLowerCase() !== REALITY_USDC_ADDRESS.toLowerCase()) continue;
            try {
              const decoded = decodeEventLog({
                abi: REALITY_ERC20_ABI,
                data: log.data,
                topics: log.topics,
              });
              if (decoded.eventName === "LogNewQuestion") {
                const args = decoded.args as { question_id?: Hex };
                if (args.question_id) {
                  questionId = args.question_id;
                  break;
                }
              }
            } catch {
              // ignore unrelated logs
            }
          }
        }
      }

      setCreatedResult({
        questionId,
        txHash: tx.transactionHash ?? null,
        title: formattedTitle,
      });
      setTitle("");
      setReferenceUrl("");
      void refreshMarkets();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not create prediction market.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main id="mixtape-ui" className="mixtape-ui">
      <div className="mt-page mt-predict-page">
        <header className="mt-header">
          <Link href="/" className="mt-brand" aria-label="Creative Mixtape home">
            <MixtapeMark />
            <span>MIXTAPE</span>
          </Link>
          <nav className="mt-header-nav" aria-label="Predictions navigation">
            <Link href="/" className="mt-predict-nav-link">
              Home
            </Link>
            <a
              href="https://tv.creativeplatform.xyz/predict"
              target="_blank"
              rel="noopener noreferrer"
              className="mt-predict-nav-link"
            >
              Creative TV ↗
            </a>
            <div className="mt-auth">
              <SignInButton initialCreator={initialCreator} />
            </div>
          </nav>
        </header>

        <section className="mt-predict-hero">
          <div>
            <p className="mt-kicker">BASE USDC · REALITY.ETH + KLEROS</p>
            <h1>Prediction Markets</h1>
            <p className="mt-predict-lede">
              Shared on-chain discovery markets across Creative Mixtape and Creative TV. Bond answers
              in Base USDC with Kleros General Policy arbitration.
            </p>
          </div>
          <div className="mt-predict-hero-actions">
            <button
              type="button"
              className="mt-primary"
              onClick={() => setCreateOpen((open) => !open)}
            >
              {createOpen ? "Close creator" : "+ Create USDC prediction"}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={refreshing}
              onClick={() => void refreshMarkets()}
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </section>

        <div className="mt-predict-meta-strip">
          <span>
            Contract:{" "}
            <a
              href={`https://basescan.org/address/${REALITY_USDC_ADDRESS}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {REALITY_USDC_ADDRESS.slice(0, 8)}…{REALITY_USDC_ADDRESS.slice(-6)}
            </a>
          </span>
          {arbitratorAddress ? (
            <span>
              Kleros Arbitrator:{" "}
              <a
                href={`https://basescan.org/address/${arbitratorAddress}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {arbitratorAddress.slice(0, 8)}…{arbitratorAddress.slice(-6)}
              </a>
            </span>
          ) : null}
          <span>Tiers: $1 Casual · $10 Creator · $100 Brand</span>
        </div>

        {createOpen ? (
          <section className="mt-predict-card mt-predict-create" aria-label="Create prediction">
            <h2>Create a Base USDC Prediction</h2>
            <div className="mt-predict-presets">
              {QUICK_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="mt-predict-chip"
                  onClick={() => {
                    setTitle(preset.title);
                    setCategory(preset.category);
                    setQuestionType("bool");
                    setBondTier(preset.tier);
                    const match = USDC_BOND_TIERS.find((t) => t.id === preset.tier);
                    if (match) setMinBondUsdc(match.minBondUsdc);
                    setTimeoutSeconds(preset.timeout);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <form className="mt-predict-form" onSubmit={(e) => void handleCreate(e)}>
              <label className="modal-field">
                <span>Question</span>
                <input
                  type="text"
                  required
                  minLength={5}
                  placeholder="Will this video/playlist reach …?"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </label>

              <div className="mt-predict-form-row">
                <label className="modal-field">
                  <span>Reference link (included on-chain for jurors)</span>
                  <input
                    type="url"
                    placeholder="https://tv.creativeplatform.xyz/discover/…"
                    value={referenceUrl}
                    onChange={(e) => setReferenceUrl(e.target.value)}
                  />
                </label>

                <label className="modal-field">
                  <span>Market deadline (answers open at this time)</span>
                  <input
                    type="datetime-local"
                    required
                    value={deadlineLocal}
                    onChange={(e) => setDeadlineLocal(e.target.value)}
                  />
                </label>
              </div>

              {title.trim() && deadlineLocal ? (
                <p className="mt-predict-lede" role="status">
                  <strong>On-chain question preview:</strong>{" "}
                  {formatSelfContainedQuestionText({
                    title,
                    sourceUrl: referenceUrl,
                    deadlineUnixSeconds: Math.floor(new Date(deadlineLocal).getTime() / 1000),
                  })}{" "}
                  (Opens{" "}
                  {Number.isFinite(new Date(deadlineLocal).getTime())
                    ? formatUtcDeadline(Math.floor(new Date(deadlineLocal).getTime() / 1000))
                    : "invalid date"}{" "}
                  · Challenge period {Math.round(timeoutSeconds / 3600)}h)
                </p>
              ) : null}

              <div className="mt-predict-form-row">
                <label className="modal-field">
                  <span>Type</span>
                  <select
                    value={questionType}
                    onChange={(e) => setQuestionType(e.target.value as PredictionQuestionType)}
                  >
                    <option value="bool">Yes / No (Template 0)</option>
                    <option value="single-select">Single-select (Template 2)</option>
                  </select>
                </label>

                <label className="modal-field">
                  <span>Category</span>
                  <select value={category} onChange={(e) => setCategory(e.target.value)}>
                    {PREDICTION_CATEGORIES.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="modal-field">
                  <span>Challenge Period</span>
                  <select
                    value={timeoutSeconds}
                    onChange={(e) => setTimeoutSeconds(Number(e.target.value))}
                  >
                    {CHALLENGE_TIMEOUT_OPTIONS.map((opt) => (
                      <option key={opt.seconds} value={opt.seconds}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {questionType === "single-select" ? (
                <label className="modal-field">
                  <span>Outcomes (one per line, at least 2)</span>
                  <textarea
                    rows={3}
                    value={outcomesText}
                    onChange={(e) => setOutcomesText(e.target.value)}
                  />
                </label>
              ) : null}

              <div className="mt-predict-tiers">
                <span className="mt-predict-label">Minimum Bond Tier (USDC)</span>
                <div className="mt-predict-tier-grid">
                  {USDC_BOND_TIERS.map((tier) => (
                    <button
                      key={tier.id}
                      type="button"
                      className={`mt-predict-tier-btn${bondTier === tier.id ? " is-active" : ""}`}
                      onClick={() => {
                        setBondTier(tier.id);
                        setMinBondUsdc(tier.minBondUsdc);
                      }}
                    >
                      <strong>{tier.label}</strong>
                      <small>{tier.rangeLabel}</small>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`mt-predict-tier-btn${bondTier === "custom" ? " is-active" : ""}`}
                    onClick={() => setBondTier("custom")}
                  >
                    <strong>Custom</strong>
                    <small>Any USDC</small>
                  </button>
                </div>
              </div>

              <div className="mt-predict-form-row">
                <label className="modal-field">
                  <span>Minimum bond (USDC)</span>
                  <input
                    type="number"
                    min="0"
                    step="0.000001"
                    value={minBondUsdc}
                    onChange={(e) => {
                      setMinBondUsdc(e.target.value);
                      const matched = USDC_BOND_TIERS.find(
                        (t) => t.minBondUsdc === e.target.value.trim(),
                      );
                      setBondTier(matched ? matched.id : "custom");
                    }}
                  />
                </label>

                <label className="modal-field">
                  <span>Optional reward bounty (USDC)</span>
                  <input
                    type="number"
                    min="0"
                    step="0.000001"
                    value={bountyUsdc}
                    onChange={(e) => setBountyUsdc(e.target.value)}
                  />
                </label>
              </div>

              <p className="mt-predict-note">
                Answers double the previous bond on each challenge. Arbitration via Kleros General
                Policy is optional (~0.081 ETH paid on Ethereum Mainnet, ~5-day Base bridge if
                disputed).
              </p>

              {formError ? (
                <p className="mt-error" role="alert">
                  {formError}
                </p>
              ) : null}

              <button type="submit" className="mt-primary" disabled={submitting}>
                {submitting
                  ? "Submitting on Base…"
                  : authenticated
                    ? "Create Prediction (Base USDC)"
                    : "Sign in to Create"}
              </button>
            </form>

            {createdResult ? (
              <div className="mt-predict-success" role="status">
                <strong>Prediction submitted on Base!</strong>
                <p>{createdResult.title}</p>
                <div className="mt-predict-success-links">
                  {createdResult.questionId ? (
                    <>
                      <Link href={`/predict/${createdResult.questionId}`} className="mt-primary">
                        Open in Mixtape
                      </Link>
                      <a
                        href={buildRealityDappQuestionUrl(createdResult.questionId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="secondary-button"
                      >
                        Verify on Reality.eth ↗
                      </a>
                      <a
                        href={buildCreativeTvQuestionUrl(createdResult.questionId)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="secondary-button"
                      >
                        Open on Creative TV ↗
                      </a>
                    </>
                  ) : null}
                  {createdResult.txHash ? (
                    <a
                      href={`https://basescan.org/tx/${createdResult.txHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="secondary-button"
                    >
                      BaseScan Tx ↗
                    </a>
                  ) : null}
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {!marketsAvailable ? <p className="mt-predict-note" role="status">Prediction feeds temporarily unavailable. Refresh to try again.</p> : null}

        <section className="mt-predict-controls" aria-label="Filter predictions">
          <input
            type="search"
            aria-label="Search prediction markets"
            placeholder="Search markets by topic or title…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            aria-label="Filter by category"
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
          >
            <option value="all">All categories</option>
            {PREDICTION_CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
          <form className="mt-predict-jump" onSubmit={handleJump}>
            <input
              type="text"
              aria-label="Open question by 0x ID"
              placeholder="Jump to 0x… question ID"
              value={jumpId}
              onChange={(e) => setJumpId(e.target.value)}
            />
            <button
              type="submit"
              className="secondary-button"
              disabled={!/^0x[a-fA-F0-9]{64}$/.test(jumpId.trim())}
            >
              Open
            </button>
          </form>
        </section>

        {!marketsAvailable && filteredMarkets.length === 0 ? null : filteredMarkets.length === 0 ? (
          <div className="mt-empty mt-predict-empty">
            <h3>No Base USDC predictions found yet.</h3>
            <p>
              Launch the first community or test market above — markets created here or on Creative
              TV share the same Reality.eth USDC contract on Base.
            </p>
            <button type="button" onClick={() => setCreateOpen(true)}>
              Create the first USDC prediction +
            </button>
          </div>
        ) : (
          <div className="mt-predict-grid">
            {filteredMarkets.map((market) => {
              const lifecycle = getRealityMarketLifecycle({
                openingTs: market.openingTs,
                finalizeTs: market.finalizeTs,
                isPendingArbitration: market.isPendingArbitration,
                isFinalized: market.isFinalized,
              });
              const statusLabel =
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
              <article key={market.id} className="mt-predict-card">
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
                    {statusLabel}
                  </span>
                </div>
                <h3>
                  <Link href={`/predict/${market.id}`}>{market.title}</Link>
                </h3>
                <dl className="mt-predict-stats">
                  <div>
                    <dt>Min bond</dt>
                    <dd>{formatUsdcUnits(market.minBond || "0")} USDC</dd>
                  </div>
                  <div>
                    <dt>Leading</dt>
                    <dd>
                      {market.leadingLabel
                        ? `${market.leadingLabel} (${formatUsdcUnits(market.leadingBond)} USDC)`
                        : "Unanswered"}
                    </dd>
                  </div>
                  {BigInt(market.bounty || "0") > BigInt(0) ? (
                    <div>
                      <dt>Bounty</dt>
                      <dd>{formatUsdcUnits(market.bounty)} USDC</dd>
                    </div>
                  ) : null}
                </dl>
                <div className="mt-predict-card-actions">
                  <Link href={`/predict/${market.id}`} className="mt-primary">
                    {lifecycle.isFinalized
                      ? "View / Claim"
                      : lifecycle.isScheduled || lifecycle.isPendingArbitration
                        ? "View market"
                        : "Predict (USDC)"}
                  </Link>
                  <a
                    href={market.realityUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="secondary-button"
                  >
                    Reality.eth ↗
                  </a>
                </div>
              </article>
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}

import {
  encodeFunctionData,
  formatUnits,
  getAddress,
  isAddress,
  keccak256,
  padHex,
  parseAbi,
  parseUnits,
  stringToHex,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { ERC20_ABI, USDC_ADDRESS } from "./tokens";
import type { CallRequest } from "./smart-wallet";

export const REALITY_USDC_ADDRESS =
  "0xFA4fCBb87e21Ab77CcdfA4D513247DEA2be95321" as const;
export const REALITY_ETH_LEGACY_ADDRESS =
  "0x2F39f464d16402Ca3D8527dA89617b73DE2F60e8" as const;
export const REALITY_KLEROS_USDC_ARBITRATOR =
  "0x6116E64366A1D70A270235f31C8Ff29012E58812" as const;
export const REALITY_KLEROS_LEGACY_ORACLE =
  "0x05295972F75cFeE7fE66E6BDDC0435c9Fd083D18" as const;
export const REALITY_KLEROS_LEGACY_PRECOG =
  "0xd04f24364687dBD6db67D2101faE59e91a6e605B" as const;
export const REALITY_USDC_DEPLOY_BLOCK = BigInt(68_001_879);

export const UNIT_SEPARATOR = "\u241f";

export const INVALID_ANSWER_HEX =
  "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" as const;
export const ANSWERED_TOO_SOON_HEX =
  "0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe" as const;
export const YES_ANSWER_HEX =
  "0x0000000000000000000000000000000000000000000000000000000000000001" as const;
export const NO_ANSWER_HEX = zeroHash;

export type PredictionQuestionType = "bool" | "single-select";
export type UsdcBondTierId = "casual" | "creator" | "brand";
export type RealityMarketPhase =
  | "scheduled"
  | "open"
  | "finalizing"
  | "arbitration"
  | "finalized";

export type RealityMarketLifecycle = {
  phase: RealityMarketPhase;
  canSubmitAnswer: boolean;
  isScheduled: boolean;
  isFinalizing: boolean;
  isPendingArbitration: boolean;
  isFinalized: boolean;
};

/**
 * Computes Reality.eth market lifecycle strictly from `opening_ts`, `finalize_ts`,
 * and `is_pending_arbitration` — NEVER from `opening_ts + timeout`, because
 * unanswered questions stay open indefinitely and every new answer resets `finalize_ts`.
 */
export function getRealityMarketLifecycle(params: {
  openingTs: number;
  finalizeTs: number;
  isPendingArbitration: boolean;
  isFinalized?: boolean;
  nowSec?: number;
}): RealityMarketLifecycle {
  const now = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (params.isPendingArbitration) {
    return {
      phase: "arbitration",
      canSubmitAnswer: false,
      isScheduled: false,
      isFinalizing: false,
      isPendingArbitration: true,
      isFinalized: false,
    };
  }
  if (Boolean(params.isFinalized) || (params.finalizeTs > 0 && params.finalizeTs <= now)) {
    return {
      phase: "finalized",
      canSubmitAnswer: false,
      isScheduled: false,
      isFinalizing: false,
      isPendingArbitration: false,
      isFinalized: true,
    };
  }
  if (params.openingTs > now) {
    return {
      phase: "scheduled",
      canSubmitAnswer: false,
      isScheduled: true,
      isFinalizing: false,
      isPendingArbitration: false,
      isFinalized: false,
    };
  }
  if (params.finalizeTs > now) {
    return {
      phase: "finalizing",
      canSubmitAnswer: true,
      isScheduled: false,
      isFinalizing: true,
      isPendingArbitration: false,
      isFinalized: false,
    };
  }
  return {
    phase: "open",
    canSubmitAnswer: true,
    isScheduled: false,
    isFinalizing: false,
    isPendingArbitration: false,
    isFinalized: false,
  };
}

export const USDC_BOND_TIERS: ReadonlyArray<{
  id: UsdcBondTierId;
  label: string;
  rangeLabel: string;
  minBondUsdc: string;
  minBondUnits: bigint;
  description: string;
}> = [
  {
    id: "casual",
    label: "Casual ($1 min)",
    rangeLabel: "$1–$10 USDC",
    minBondUsdc: "1",
    minBondUnits: BigInt(1_000_000),
    description: "Casual community participation",
  },
  {
    id: "creator",
    label: "Creator ($10 min)",
    rangeLabel: "$10–$100 USDC",
    minBondUsdc: "10",
    minBondUnits: BigInt(10_000_000),
    description: "Competitive creator markets",
  },
  {
    id: "brand",
    label: "Brand ($100 min)",
    rangeLabel: "$100–$1,000+ USDC",
    minBondUsdc: "100",
    minBondUnits: BigInt(100_000_000),
    description: "Brand campaigns and escalated challenges",
  },
];

export const PREDICTION_CATEGORIES = [
  { value: "mixtape", label: "Mixtape & Music" },
  { value: "creative tv", label: "Creative TV" },
  { value: "songchain", label: "Songchain" },
  { value: "entertainment", label: "Entertainment" },
  { value: "general", label: "General" },
] as const;

export const DEFAULT_CHALLENGE_TIMEOUT_SECONDS = 86_400;

export const CHALLENGE_TIMEOUT_OPTIONS = [
  { label: "24 hours (recommended)", seconds: 86_400 },
  { label: "48 hours", seconds: 172_800 },
  { label: "3 days", seconds: 259_200 },
  { label: "7 days", seconds: 604_800 },
  { label: "1 hour (fast test)", seconds: 3_600 },
] as const;

export function formatUtcDeadline(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
    .format(date)
    .replace(/\s+at\s+/i, ", ")
    .replace(/\b24:(\d{2})\b/, "00:$1");
  return `${formatted} UTC`;
}

export function normalizeReferenceUrl(raw?: string | null): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

const GENERATED_DEADLINE_SUFFIX_RE =
  /\s+before\s+[A-Z][a-z]+\s+\d{1,2},\s+\d{4},\s+\d{2}:\d{2}\s+UTC$/;

/**
 * Produces self-contained, juror-readable on-chain question text by automatically
 * including the canonical reference URL (when provided) and exact UTC deadline.
 */
export function formatSelfContainedQuestionText(params: {
  title: string;
  sourceUrl?: string | null;
  deadlineUnixSeconds: number;
}): string {
  const baseRaw = params.title.trim().replaceAll(UNIT_SEPARATOR, " ");
  if (!baseRaw) return "";

  const hadQuestionMark = baseRaw.endsWith("?");
  let body = (hadQuestionMark ? baseRaw.slice(0, -1).trim() : baseRaw)
    .replace(GENERATED_DEADLINE_SUFFIX_RE, "")
    .trim();

  const referenceUrl = normalizeReferenceUrl(params.sourceUrl);
  if (referenceUrl && !body.includes(referenceUrl)) {
    body = `${body} (${referenceUrl})`;
  }

  const hasDeadline =
    Number.isFinite(params.deadlineUnixSeconds) && params.deadlineUnixSeconds > 0;
  if (hasDeadline) {
    const deadlineLabel = formatUtcDeadline(params.deadlineUnixSeconds);
    if (!body.includes(deadlineLabel)) {
      body = `${body} before ${deadlineLabel}`;
    }
  }

  return hadQuestionMark || hasDeadline ? `${body}?` : body;
}

export const REALITY_ERC20_ABI = parseAbi([
  "function askQuestionERC20(uint256 template_id, string question, address arbitrator, uint32 timeout, uint32 opening_ts, uint256 nonce, uint256 tokens) returns (bytes32)",
  "function askQuestionWithMinBondERC20(uint256 template_id, string question, address arbitrator, uint32 timeout, uint32 opening_ts, uint256 nonce, uint256 min_bond, uint256 tokens) returns (bytes32)",
  "function submitAnswerERC20(bytes32 question_id, bytes32 answer, uint256 max_previous, uint256 tokens)",
  "function claimWinnings(bytes32 question_id, bytes32[] history_hashes, address[] addrs, uint256[] bonds, bytes32[] answers)",
  "function withdraw()",
  "function balanceOf(address user) view returns (uint256)",
  "function isFinalized(bytes32 question_id) view returns (bool)",
  "function getFinalAnswer(bytes32 question_id) view returns (bytes32)",
  "function arbitrator_question_fees(address arbitrator) view returns (uint256)",
  "function questions(bytes32 question_id) view returns (bytes32 content_hash, address arbitrator, uint32 opening_ts, uint32 timeout, uint32 finalize_ts, bool is_pending_arbitration, uint256 bounty, bytes32 best_answer, bytes32 history_hash, uint256 bond, uint256 min_bond)",
  "event LogNewQuestion(bytes32 indexed question_id, address indexed user, uint256 template_id, string question, bytes32 indexed content_hash, address arbitrator, uint32 timeout, uint32 opening_ts, uint256 nonce, uint256 created)",
  "event LogNewAnswer(bytes32 answer, bytes32 indexed question_id, bytes32 history_hash, address indexed user, uint256 bond, uint256 ts, bool is_commitment)",
  "event LogMinimumBond(bytes32 indexed question_id, uint256 min_bond)",
]);

export const KLEROS_PROXY_ABI = parseAbi([
  "function realitio() view returns (address)",
]);

export function getRealityUsdcArbitrator(): Address {
  const envRaw = process.env.NEXT_PUBLIC_REALITY_USDC_ARBITRATOR;
  if (envRaw !== undefined) {
    const trimmed = envRaw.trim();
    if (!trimmed || !isAddress(trimmed)) {
      throw new Error("Invalid NEXT_PUBLIC_REALITY_USDC_ARBITRATOR address.");
    }
    const addr = getAddress(trimmed);
    const blocked = [
      zeroAddress,
      REALITY_KLEROS_LEGACY_ORACLE,
      REALITY_KLEROS_LEGACY_PRECOG,
      REALITY_USDC_ADDRESS,
      REALITY_ETH_LEGACY_ADDRESS,
    ];
    if (blocked.some((b) => b.toLowerCase() === addr.toLowerCase())) {
      throw new Error("Legacy ETH or invalid arbitrator cannot be used for USDC markets.");
    }
    return addr;
  }
  return getAddress(REALITY_KLEROS_USDC_ARBITRATOR);
}

export function parseUsdcInput(input: string): bigint {
  const clean = input.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(clean)) {
    throw new Error("Enter a non-negative USDC amount with up to 6 decimals.");
  }
  return parseUnits(clean, 6);
}

export function formatUsdcUnits(amount: bigint | string): string {
  const value = typeof amount === "string" ? BigInt(amount || "0") : amount;
  return formatUnits(value, 6);
}

export function minBondRequired(minBond: bigint, leadingBond: bigint): bigint {
  if (leadingBond > BigInt(0)) {
    const doubled = leadingBond * BigInt(2);
    return doubled > minBond ? doubled : minBond;
  }
  return minBond > BigInt(0) ? minBond : BigInt(1_000_000);
}

export function encodeRealityQuestionText(params: {
  type: PredictionQuestionType;
  title: string;
  outcomes?: string[];
  category?: string;
  language?: string;
}): { templateId: number; questionText: string } {
  const title = params.title.trim().replaceAll(UNIT_SEPARATOR, " ");
  if (title.length < 5) {
    throw new Error("Enter a clear question of at least 5 characters.");
  }
  const category = (params.category || "mixtape").trim().replaceAll(UNIT_SEPARATOR, " ");
  const language = (params.language || "en").trim().replaceAll(UNIT_SEPARATOR, " ");

  if (params.type === "single-select") {
    const cleaned = (params.outcomes ?? [])
      .map((item) => item.trim().replaceAll(UNIT_SEPARATOR, " "))
      .filter(Boolean);
    if (cleaned.length < 2) {
      throw new Error("Single-select questions need at least 2 outcomes.");
    }
    const quoted = cleaned.map((item) => JSON.stringify(item)).join(",");
    return {
      templateId: 2,
      questionText: [title, quoted, category, language].join(UNIT_SEPARATOR),
    };
  }

  return {
    templateId: 0,
    questionText: [title, category, language].join(UNIT_SEPARATOR),
  };
}

export type DecodedQuestionText = {
  title: string;
  type: PredictionQuestionType;
  outcomes: string[];
  category: string;
  language: string;
};

export function decodeRealityQuestionText(
  raw: string,
  templateId?: number | string | bigint,
): DecodedQuestionText {
  const parts = (raw || "").split(UNIT_SEPARATOR);
  const tid = Number(templateId ?? 0);
  const title = (parts[0] || raw || "Untitled prediction").trim();

  if (tid === 2 || tid === 3) {
    const rawOutcomes = parts[1] || "";
    let outcomes: string[] = [];
    try {
      const parsed = JSON.parse(`[${rawOutcomes}]`) as unknown;
      if (Array.isArray(parsed)) {
        outcomes = parsed.map((v) => String(v).trim()).filter(Boolean);
      }
    } catch {
      outcomes = rawOutcomes
        .split(",")
        .map((v) => v.replace(/^["']|["']$/g, "").trim())
        .filter(Boolean);
    }
    return {
      title,
      type: "single-select",
      outcomes: outcomes.length >= 2 ? outcomes : ["Option A", "Option B"],
      category: (parts[2] || "general").trim(),
      language: (parts[3] || "en").trim(),
    };
  }

  return {
    title,
    type: "bool",
    outcomes: ["Yes", "No"],
    category: (parts[1] || "general").trim(),
    language: (parts[2] || "en").trim(),
  };
}

export function encodeAnswerBytes32(
  type: PredictionQuestionType,
  value: string,
): Hex {
  if (type === "bool") {
    if (value === "true" || value === "yes" || value === "1") return YES_ANSWER_HEX;
    if (value === "false" || value === "no" || value === "0") return NO_ANSWER_HEX;
    throw new Error("Select Yes or No.");
  }
  const idx = Number.parseInt(value, 10);
  if (!Number.isInteger(idx) || idx < 0) {
    throw new Error("Select a valid outcome.");
  }
  return padHex(toHex(BigInt(idx)), { size: 32 });
}

export function decodeAnswerLabel(
  answerHex: string | null | undefined,
  type: PredictionQuestionType,
  outcomes: string[],
): string | null {
  if (!answerHex) return null;
  const lower = answerHex.toLowerCase();
  if (lower === INVALID_ANSWER_HEX) return "Invalid";
  if (lower === ANSWERED_TOO_SOON_HEX) return "Answered too soon";

  if (type === "bool") {
    if (lower === YES_ANSWER_HEX) return "Yes";
    if (lower === NO_ANSWER_HEX) return "No";
  }

  for (const outcome of outcomes) {
    if (keccak256(stringToHex(outcome)).toLowerCase() === lower) {
      return outcome;
    }
  }

  try {
    const idx = Number(BigInt(lower));
    if (idx >= 0 && idx < outcomes.length) {
      return outcomes[idx];
    }
  } catch {
    // fall through
  }

  return `${answerHex.slice(0, 10)}…${answerHex.slice(-6)}`;
}

export function buildRealityDappQuestionUrl(
  questionId: string,
  contract: Address = REALITY_USDC_ADDRESS,
  chainId = 8453,
): string {
  return `https://reality.eth.link/app/index.html#!/network/${chainId}/contract/${contract}/question/${contract}-${questionId.trim()}`;
}

export function buildCreativeTvQuestionUrl(questionId: string): string {
  return `https://tv.creativeplatform.xyz/predict/${questionId.trim()}`;
}

export type AnswerHistoryEntry = {
  answer: Hex;
  historyHash: Hex;
  user: Address;
  bond: string;
  ts: number;
  isCommitment: boolean;
};

export function buildClaimWinningsParams(entries: AnswerHistoryEntry[]) {
  const newestFirst = [...entries].reverse();
  return {
    historyHashes: newestFirst.map((_, i) => newestFirst[i + 1]?.historyHash ?? zeroHash),
    addrs: newestFirst.map((entry) => entry.user),
    bonds: newestFirst.map((entry) => BigInt(entry.bond)),
    answers: newestFirst.map((entry) => entry.answer),
  };
}

async function buildUsdcShortfallApproveCall(
  publicClient: Pick<PublicClient, "readContract">,
  account: Address,
  amount: bigint,
): Promise<CallRequest | null> {
  if (amount <= BigInt(0)) return null;
  const credit = (await publicClient.readContract({
    address: REALITY_USDC_ADDRESS,
    abi: REALITY_ERC20_ABI,
    functionName: "balanceOf",
    args: [account],
  })) as bigint;
  const needed = amount - credit;
  if (needed <= BigInt(0)) return null;

  const allowance = (await publicClient.readContract({
    address: USDC_ADDRESS,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [account, REALITY_USDC_ADDRESS],
  })) as bigint;
  if (allowance >= needed) return null;

  return {
    to: USDC_ADDRESS,
    data: encodeFunctionData({
      abi: ERC20_ABI,
      functionName: "approve",
      args: [REALITY_USDC_ADDRESS, needed],
    }),
    value: BigInt(0),
  };
}

export async function buildCreateQuestionCalls(
  publicClient: Pick<PublicClient, "readContract">,
  account: Address,
  params: {
    templateId: number;
    questionText: string;
    timeout: number;
    openingTs: number;
    nonce: bigint;
    minBond: bigint;
    bounty: bigint;
  },
): Promise<{ calls: CallRequest[]; arbitrator: Address }> {
  const arbitrator = getRealityUsdcArbitrator();
  const realitio = (await publicClient.readContract({
    address: arbitrator,
    abi: KLEROS_PROXY_ABI,
    functionName: "realitio",
  })) as Address;
  if (realitio.toLowerCase() !== REALITY_USDC_ADDRESS.toLowerCase()) {
    throw new Error("Kleros arbitrator proxy does not point to Base USDC Reality.eth.");
  }

  const fee = (await publicClient.readContract({
    address: REALITY_USDC_ADDRESS,
    abi: REALITY_ERC20_ABI,
    functionName: "arbitrator_question_fees",
    args: [arbitrator],
  })) as bigint;
  if (params.bounty < fee) {
    throw new Error(`Question funding must be at least ${formatUsdcUnits(fee)} USDC.`);
  }

  const calls: CallRequest[] = [];
  const approveCall = await buildUsdcShortfallApproveCall(
    publicClient,
    account,
    params.bounty,
  );
  if (approveCall) calls.push(approveCall);

  const data =
    params.minBond > BigInt(0)
      ? encodeFunctionData({
          abi: REALITY_ERC20_ABI,
          functionName: "askQuestionWithMinBondERC20",
          args: [
            BigInt(params.templateId),
            params.questionText,
            arbitrator,
            params.timeout,
            params.openingTs,
            params.nonce,
            params.minBond,
            params.bounty,
          ],
        })
      : encodeFunctionData({
          abi: REALITY_ERC20_ABI,
          functionName: "askQuestionERC20",
          args: [
            BigInt(params.templateId),
            params.questionText,
            arbitrator,
            params.timeout,
            params.openingTs,
            params.nonce,
            params.bounty,
          ],
        });

  calls.push({ to: REALITY_USDC_ADDRESS, data, value: BigInt(0) });
  return { calls, arbitrator };
}

export async function buildSubmitAnswerCalls(
  publicClient: Pick<PublicClient, "readContract">,
  account: Address,
  params: {
    questionId: Hex;
    answer: Hex;
    maxPrevious: bigint;
    bond: bigint;
  },
): Promise<CallRequest[]> {
  if (params.bond <= BigInt(0)) {
    throw new Error("Bond must be greater than 0 USDC.");
  }
  const calls: CallRequest[] = [];
  const approveCall = await buildUsdcShortfallApproveCall(
    publicClient,
    account,
    params.bond,
  );
  if (approveCall) calls.push(approveCall);

  calls.push({
    to: REALITY_USDC_ADDRESS,
    data: encodeFunctionData({
      abi: REALITY_ERC20_ABI,
      functionName: "submitAnswerERC20",
      args: [params.questionId, params.answer, params.maxPrevious, params.bond],
    }),
    value: BigInt(0),
  });
  return calls;
}

export function buildClaimWinningsCall(
  questionId: Hex,
  entries: AnswerHistoryEntry[],
): CallRequest {
  const { historyHashes, addrs, bonds, answers } = buildClaimWinningsParams(entries);
  return {
    to: REALITY_USDC_ADDRESS,
    data: encodeFunctionData({
      abi: REALITY_ERC20_ABI,
      functionName: "claimWinnings",
      args: [questionId, historyHashes, addrs, bonds, answers],
    }),
    value: BigInt(0),
  };
}

export function buildWithdrawCall(): CallRequest {
  return {
    to: REALITY_USDC_ADDRESS,
    data: encodeFunctionData({
      abi: REALITY_ERC20_ABI,
      functionName: "withdraw",
      args: [],
    }),
    value: BigInt(0),
  };
}

export type PredictionMarketSummary = {
  id: Hex;
  title: string;
  type: PredictionQuestionType;
  outcomes: string[];
  category: string;
  language: string;
  arbitrator: Address;
  created: number;
  openingTs: number;
  timeout: number;
  finalizeTs: number;
  isPendingArbitration: boolean;
  isFinalized: boolean;
  bounty: string;
  minBond: string;
  leadingBond: string;
  bestAnswer: Hex;
  leadingLabel: string | null;
  historyHash: Hex;
  realityUrl: string;
  creativeTvUrl: string;
};

import {
  createPublicClient,
  encodePacked,
  http,
  keccak256,
  parseAbiItem,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import { readBoundedLogs } from "./bounded-rpc-logs";
import { getServerAlchemyRpcUrl, getServerAlchemyUpstreamHeaders } from "./alchemy-server";
import {
  buildCreativeTvQuestionUrl,
  buildRealityDappQuestionUrl,
  decodeAnswerLabel,
  decodeRealityQuestionText,
  getRealityUsdcArbitrator,
  REALITY_ERC20_ABI,
  REALITY_USDC_ADDRESS,
  REALITY_USDC_DEPLOY_BLOCK,
  type AnswerHistoryEntry,
  type PredictionMarketSummary,
} from "./reality-predictions";

const LOG_NEW_QUESTION = parseAbiItem(
  "event LogNewQuestion(bytes32 indexed question_id, address indexed user, uint256 template_id, string question, bytes32 indexed content_hash, address arbitrator, uint32 timeout, uint32 opening_ts, uint256 nonce, uint256 created)",
);
const LOG_NEW_ANSWER = parseAbiItem(
  "event LogNewAnswer(bytes32 answer, bytes32 indexed question_id, bytes32 history_hash, address indexed user, uint256 bond, uint256 ts, bool is_commitment)",
);

function createBasePublicClient() {
  const rpcUrl = getServerAlchemyRpcUrl();
  return createPublicClient({
    chain: base,
    transport: http(rpcUrl, {
      timeout: 5_000,
      retryCount: 0,
      fetchOptions: {
        cache: "no-store",
        ...(rpcUrl.includes(".g.alchemy.com")
          ? { headers: getServerAlchemyUpstreamHeaders() }
          : {})
      }
    })
  });
}

function getSubgraphUrl(): string | null {
  return process.env.GRAPH_STUDIO_CREATIVE_PLATFORM_URL?.trim() || null;
}

async function fetchSubgraphQuestions(limit = 50): Promise<PredictionMarketSummary[] | null> {
  const url = getSubgraphUrl();
  if (!url) return null;

  const apiKey =
    process.env.GRAPH_API_KEY?.trim() || process.env.THE_GRAPH_API_KEY?.trim() || "";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey && url.includes("thegraph.com")) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: `query MixtapeUsdcQuestions($first: Int!, $contract: Bytes!) {
          questions(
            first: $first
            where: { contract: $contract }
            orderBy: created
            orderDirection: desc
          ) {
            id
            contract
            template_id
            question
            created
            opening_ts
            timeout
            finalize_ts
            is_pending_arbitration
            bounty
            best_answer
            history_hash
            arbitrator
            min_bond
            last_bond
          }
        }`,
        variables: { first: limit, contract: REALITY_USDC_ADDRESS.toLowerCase() },
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as {
      data?: { questions?: Array<Record<string, unknown>> };
      errors?: unknown[];
    };
    if (json.errors?.length || !Array.isArray(json.data?.questions)) return null;

    const nowSec = Math.floor(Date.now() / 1000);
    return json.data.questions.map((row) => {
      const id = String(row.id) as Hex;
      const decoded = decodeRealityQuestionText(
        String(row.question ?? ""),
        String(row.template_id ?? "0"),
      );
      const finalizeTs = Number(row.finalize_ts ?? 0);
      const isPendingArbitration = Boolean(row.is_pending_arbitration);
      const leadingBond = String(row.last_bond ?? "0");
      const bestAnswer = (String(row.best_answer ?? zeroHash) as Hex);
      const hasAnswer = BigInt(leadingBond || "0") > BigInt(0) || finalizeTs > 0;
      const isFinalized = !isPendingArbitration && finalizeTs > 0 && finalizeTs <= nowSec;

      return {
        id,
        title: decoded.title,
        type: decoded.type,
        outcomes: decoded.outcomes,
        category: decoded.category,
        language: decoded.language,
        arbitrator: String(row.arbitrator ?? getRealityUsdcArbitrator()) as Address,
        created: Number(row.created ?? 0),
        openingTs: Number(row.opening_ts ?? 0),
        timeout: Number(row.timeout ?? 0),
        finalizeTs,
        isPendingArbitration,
        isFinalized,
        bounty: String(row.bounty ?? "0"),
        minBond: String(row.min_bond ?? "0"),
        leadingBond,
        bestAnswer,
        leadingLabel: hasAnswer
          ? decodeAnswerLabel(bestAnswer, decoded.type, decoded.outcomes)
          : null,
        historyHash: String(row.history_hash ?? zeroHash) as Hex,
        realityUrl: buildRealityDappQuestionUrl(id),
        creativeTvUrl: buildCreativeTvQuestionUrl(id),
      };
    });
  } catch {
    return null;
  }
}

type QuestionMetadata = { questionText?: string; templateId?: bigint | number; created?: number };

async function fetchIndexedQuestion(questionId: Hex): Promise<QuestionMetadata | null> {
  const data = await fetchGraphData<{
    question?: { id: string; contract: string; question: string; template_id: string; created: string };
  }>(
    "query Question($id: ID!) { question(id: $id) { id contract question template_id created } }",
    { id: questionId.toLowerCase() },
  );
  const question = data?.question;
  try {
    if (!question || question.id.toLowerCase() !== questionId.toLowerCase() ||
        question.contract.toLowerCase() !== REALITY_USDC_ADDRESS.toLowerCase()) return null;
    return { questionText: question.question, templateId: BigInt(question.template_id), created: Number(question.created) };
  } catch {
    return null;
  }
}

async function fetchGraphData<T>(query: string, variables: Record<string, unknown>): Promise<T | null> {
  const url = getSubgraphUrl();
  if (!url) return null;
  const apiKey = process.env.GRAPH_API_KEY?.trim() || process.env.THE_GRAPH_API_KEY?.trim() || "";
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey && url.includes("thegraph.com")) headers.Authorization = "Bearer " + apiKey;
  try {
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify({ query, variables }),
      cache: "no-store", signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { data?: T; errors?: unknown[] };
    return json.errors?.length ? null : json.data ?? null;
  } catch {
    return null;
  }
}

function recentFromBlock(latest: bigint, lookback: bigint): bigint {
  return latest > lookback && latest - lookback > REALITY_USDC_DEPLOY_BLOCK
    ? latest - lookback
    : REALITY_USDC_DEPLOY_BLOCK;
}

async function hydrateQuestionOnChain(
  client: ReturnType<typeof createBasePublicClient>,
  questionId: Hex,
  meta?: QuestionMetadata,
): Promise<PredictionMarketSummary | null> {
  const raw = (await client.readContract({
    address: REALITY_USDC_ADDRESS,
    abi: REALITY_ERC20_ABI,
    functionName: "questions",
    args: [questionId],
  })) as readonly [
    Hex,
    Address,
    number,
    number,
    number,
    boolean,
    bigint,
    Hex,
    Hex,
    bigint,
    bigint,
  ];

  const [
    contentHash,
    arbitrator,
    openingTs,
    timeout,
    finalizeTs,
    isPendingArbitration,
    bounty,
    bestAnswer,
    historyHash,
    bond,
    minBond,
  ] = raw;

  if (timeout === 0) return null;

  let questionText = "";
  let templateId: bigint | number = 0;
  let created = Number(openingTs);
  function accept(candidate: QuestionMetadata | null): boolean {
    if (!candidate?.questionText) return false;
    try {
      const template = candidate.templateId ?? 0;
      const computed = keccak256(encodePacked(
        ["uint256", "uint32", "string"], [BigInt(template), Number(openingTs), candidate.questionText],
      ));
      if (computed.toLowerCase() !== contentHash.toLowerCase()) return false;
      questionText = candidate.questionText;
      templateId = template;
      created = candidate.created ?? Number(openingTs);
      return true;
    } catch {
      return false;
    }
  }

  if (meta) {
    // A list result already has its creation event. Never fan out into
    // separate historical scans per market, including malformed metadata.
    if (!accept(meta)) throw new Error("Unverified question creation metadata");
  } else if (!accept(await fetchIndexedQuestion(questionId))) {
    const latest = await client.getBlockNumber();
    const logs = await readBoundedLogs(recentFromBlock(latest, BigInt(50_000)), latest, (range) =>
      client.getLogs({
        address: REALITY_USDC_ADDRESS,
        event: LOG_NEW_QUESTION,
        args: { question_id: questionId },
        strict: true,
        ...range,
      }),
    );
    for (const log of logs) {
      if (accept({
        questionText: log.args.question,
        templateId: log.args.template_id,
        created: Number(log.args.created ?? openingTs),
      })) break;
    }
  }
  if (!questionText) throw new Error("Question text unavailable in index and bounded recent logs");

  const decoded = decodeRealityQuestionText(questionText || questionId, templateId);
  const nowSec = Math.floor(Date.now() / 1000);
  const hasAnswer = bond > BigInt(0) || finalizeTs > 0;
  const isFinalized = !isPendingArbitration && finalizeTs > 0 && finalizeTs <= nowSec;

  return {
    id: questionId,
    title: decoded.title,
    type: decoded.type,
    outcomes: decoded.outcomes,
    category: decoded.category,
    language: decoded.language,
    arbitrator,
    created,
    openingTs: Number(openingTs),
    timeout: Number(timeout),
    finalizeTs: Number(finalizeTs),
    isPendingArbitration,
    isFinalized,
    bounty: bounty.toString(),
    minBond: minBond.toString(),
    leadingBond: bond.toString(),
    bestAnswer,
    leadingLabel: hasAnswer
      ? decodeAnswerLabel(bestAnswer, decoded.type, decoded.outcomes)
      : null,
    historyHash,
    realityUrl: buildRealityDappQuestionUrl(questionId),
    creativeTvUrl: buildCreativeTvQuestionUrl(questionId),
  };
}

export async function listUsdcPredictions(options?: {
  limit?: number;
  onlyCanonicalArbitrator?: boolean;
}): Promise<{ markets: PredictionMarketSummary[]; source: "subgraph" | "rpc"; available: boolean }> {
  const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
  const canonicalArbitrator = getRealityUsdcArbitrator().toLowerCase();

  const fromSubgraph = await fetchSubgraphQuestions(limit);
  if (fromSubgraph && fromSubgraph.length > 0) {
    const filtered = options?.onlyCanonicalArbitrator
      ? fromSubgraph.filter((m) => m.arbitrator.toLowerCase() === canonicalArbitrator)
      : fromSubgraph;
    return { markets: filtered.slice(0, limit), source: "subgraph", available: true };
  }

  // Fallback: bounded on-chain log scan on Base Mainnet (most recent ~40,000 blocks ~22h + chunks)
  const client = createBasePublicClient();
  try {
    const latest = await client.getBlockNumber();
    const fromBlock = recentFromBlock(latest, BigInt(40_000));
    const logs = await readBoundedLogs(fromBlock, latest, (range) =>
      client.getLogs({
        address: REALITY_USDC_ADDRESS,
        event: LOG_NEW_QUESTION,
        strict: true,
        ...range,
      }),
    );

    const filteredLogs = options?.onlyCanonicalArbitrator
      ? logs.filter(
          (log) => (log.args.arbitrator ?? "").toLowerCase() === canonicalArbitrator,
        )
      : logs;

    const recent = [...filteredLogs].reverse().slice(0, limit);
    const settled = await Promise.allSettled(
      recent.map((log) =>
        log.args.question_id
          ? hydrateQuestionOnChain(client, log.args.question_id, {
              questionText: log.args.question,
              templateId: log.args.template_id,
              created: Number(log.args.created ?? 0),
            })
          : Promise.resolve(null),
      ),
    );
    const markets: PredictionMarketSummary[] = [];
    let hydratedOrVerified = 0;
    let failedCount = 0;
    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]!;
      if (outcome.status === "fulfilled") {
        if (recent[i]?.args.question_id) hydratedOrVerified += 1;
        if (outcome.value !== null) markets.push(outcome.value);
      } else {
        failedCount += 1;
      }
    }
    if (failedCount > 0 && hydratedOrVerified === 0) {
      return { markets: [], source: "rpc", available: false };
    }
    return {
      markets,
      source: "rpc",
      available: true,
    };
  } catch {
    return { markets: [], source: "rpc", available: false };
  }
}

/** Never present a truncated or corrupt hash chain as complete answer history. */
function validateCompleteHistory(entries: AnswerHistoryEntry[], tip: Hex): AnswerHistoryEntry[] | null {
  if (tip === zeroHash) return [];
  const pending = [...entries];
  const ordered: AnswerHistoryEntry[] = [];
  let prev: Hex = zeroHash;
  try {
    while (pending.length) {
      const idx = pending.findIndex((entry) =>
        keccak256(encodePacked(
          ["bytes32", "bytes32", "uint256", "address", "bool"],
          [prev, entry.answer, BigInt(entry.bond), entry.user, entry.isCommitment],
        )).toLowerCase() === entry.historyHash.toLowerCase(),
      );
      if (idx < 0) return null;
      const [entry] = pending.splice(idx, 1);
      ordered.push(entry);
      prev = entry.historyHash;
      if (prev.toLowerCase() === tip.toLowerCase()) return ordered;
    }
  } catch {
    return null;
  }
  return null;
}

async function readIndexedHistory(questionId: Hex, tip: Hex): Promise<AnswerHistoryEntry[] | null> {
  const data = await fetchGraphData<{
    answers?: Array<{ answer: Hex; history_hash: Hex; answerer: Address; bond: string; created: string; is_commitment: boolean }>;
  }>(
    "query AnswerHistory($qId: String!) { answers(first: 1000, where: {question: $qId}, orderBy: created, orderDirection: asc) { answer history_hash answerer bond created is_commitment } }",
    { qId: questionId.toLowerCase() },
  );
  if (!Array.isArray(data?.answers)) return null;
  try {
    return validateCompleteHistory(data.answers.map((a) => ({
      answer: a.answer, historyHash: a.history_hash, user: a.answerer,
      bond: a.bond, ts: Number(a.created), isCommitment: a.is_commitment,
    })), tip);
  } catch {
    return null;
  }
}

export async function getUsdcPredictionDetail(questionId: Hex, options?: { includeAnswers?: boolean }): Promise<{
  market: PredictionMarketSummary | null;
  answers: AnswerHistoryEntry[];
  available: boolean;
  historyComplete: boolean;
}> {
  const client = createBasePublicClient();
  let market: PredictionMarketSummary | null;
  try {
    market = await hydrateQuestionOnChain(client, questionId);
  } catch {
    return { market: null, answers: [], available: false, historyComplete: false };
  }
  if (!market) {
    return { market: null, answers: [], available: true, historyComplete: false };
  }
  if (market.historyHash === zeroHash) {
    return { market, answers: [], available: true, historyComplete: true };
  }
  if (options?.includeAnswers === false) {
    return { market, answers: [], available: true, historyComplete: false };
  }

  try {
    const indexed = await readIndexedHistory(questionId, market.historyHash);
    if (indexed) return { market, answers: indexed, available: true, historyComplete: true };
    const latest = await client.getBlockNumber();
    const logs = await readBoundedLogs(recentFromBlock(latest, BigInt(50_000)), latest, (range) =>
      client.getLogs({
        address: REALITY_USDC_ADDRESS,
        event: LOG_NEW_ANSWER,
        args: { question_id: questionId },
        strict: true,
        ...range,
      }),
    );
    const entries: AnswerHistoryEntry[] = logs.map((l) => ({
      answer: l.args.answer,
      historyHash: l.args.history_hash,
      user: l.args.user,
      bond: l.args.bond.toString(),
      ts: Number(l.args.ts),
      isCommitment: l.args.is_commitment,
    }));
    const answers = validateCompleteHistory(entries, market.historyHash);
    if (answers) return { market, answers, available: true, historyComplete: true };
  } catch {
    // Preserve verified market metadata but not any partial answer history.
  }
  return { market, answers: [], available: true, historyComplete: false };
}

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
      timeout: 15_000,
      retryCount: 1,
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

async function hydrateQuestionOnChain(
  client: ReturnType<typeof createBasePublicClient>,
  questionId: Hex,
  meta?: { questionText?: string; templateId?: bigint | number; created?: number },
): Promise<PredictionMarketSummary | null> {
  try {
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

    let questionText = meta?.questionText || "";
    let templateId = meta?.templateId ?? 0;
    let created = meta?.created ?? Number(openingTs);

    if (questionText) {
      try {
        const computed = keccak256(
          encodePacked(
            ["uint256", "uint32", "string"],
            [BigInt(templateId), Number(openingTs), questionText],
          ),
        );
        if (computed.toLowerCase() !== contentHash.toLowerCase()) {
          questionText = "";
        }
      } catch {
        questionText = "";
      }
    }

    if (!questionText) {
      const latest = await client.getBlockNumber();
      const fromBlock = latest > BigInt(50_000) ? latest - BigInt(50_000) : REALITY_USDC_DEPLOY_BLOCK;
      const logs = await client
        .getLogs({
          address: REALITY_USDC_ADDRESS,
          event: LOG_NEW_QUESTION,
          args: { question_id: questionId },
          fromBlock: fromBlock > REALITY_USDC_DEPLOY_BLOCK ? fromBlock : REALITY_USDC_DEPLOY_BLOCK,
          toBlock: latest,
        })
        .catch(() => []);
      const match = logs[0];
      if (match?.args?.question) {
        questionText = match.args.question;
        templateId = match.args.template_id ?? BigInt(0);
        created = Number(match.args.created ?? openingTs);
      }
    }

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
  } catch {
    return null;
  }
}

export async function listUsdcPredictions(options?: {
  limit?: number;
  onlyCanonicalArbitrator?: boolean;
}): Promise<{ markets: PredictionMarketSummary[]; source: "subgraph" | "rpc" }> {
  const limit = Math.min(Math.max(options?.limit ?? 30, 1), 100);
  const canonicalArbitrator = getRealityUsdcArbitrator().toLowerCase();

  const fromSubgraph = await fetchSubgraphQuestions(limit);
  if (fromSubgraph && fromSubgraph.length > 0) {
    const filtered = options?.onlyCanonicalArbitrator
      ? fromSubgraph.filter((m) => m.arbitrator.toLowerCase() === canonicalArbitrator)
      : fromSubgraph;
    return { markets: filtered.slice(0, limit), source: "subgraph" };
  }

  // Fallback: bounded on-chain log scan on Base Mainnet (most recent ~40,000 blocks ~22h + chunks)
  const client = createBasePublicClient();
  try {
    const latest = await client.getBlockNumber();
    const lookback = BigInt(40_000);
    const fromBlock =
      latest > lookback && latest - lookback > REALITY_USDC_DEPLOY_BLOCK
        ? latest - lookback
        : REALITY_USDC_DEPLOY_BLOCK;

    const logs = await client.getLogs({
      address: REALITY_USDC_ADDRESS,
      event: LOG_NEW_QUESTION,
      fromBlock,
      toBlock: latest,
    });

    const filteredLogs = options?.onlyCanonicalArbitrator
      ? logs.filter(
          (log) => (log.args.arbitrator ?? "").toLowerCase() === canonicalArbitrator,
        )
      : logs;

    const recent = [...filteredLogs].reverse().slice(0, limit);
    const hydrated = await Promise.all(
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
    return {
      markets: hydrated.filter((m): m is PredictionMarketSummary => m !== null),
      source: "rpc",
    };
  } catch {
    return { markets: [], source: "rpc" };
  }
}

export async function getUsdcPredictionDetail(questionId: Hex): Promise<{
  market: PredictionMarketSummary | null;
  answers: AnswerHistoryEntry[];
}> {
  const client = createBasePublicClient();
  const market = await hydrateQuestionOnChain(client, questionId);
  if (!market) {
    return { market: null, answers: [] };
  }

  let answers: AnswerHistoryEntry[] = [];
  if (market.historyHash !== zeroHash) {
    try {
      const latest = await client.getBlockNumber();
      const fromBlock = latest > BigInt(50_000) ? latest - BigInt(50_000) : REALITY_USDC_DEPLOY_BLOCK;
      const logs = await client.getLogs({
        address: REALITY_USDC_ADDRESS,
        event: LOG_NEW_ANSWER,
        args: { question_id: questionId },
        fromBlock: fromBlock > REALITY_USDC_DEPLOY_BLOCK ? fromBlock : REALITY_USDC_DEPLOY_BLOCK,
        toBlock: latest,
      });

      const pending = logs
        .filter((l) => l.args.answer && l.args.history_hash && l.args.user)
        .map((l) => ({
          answer: l.args.answer as Hex,
          historyHash: l.args.history_hash as Hex,
          user: l.args.user as Address,
          bond: (l.args.bond ?? BigInt(0)).toString(),
          ts: Number(l.args.ts ?? 0),
          isCommitment: Boolean(l.args.is_commitment),
        }));

      // Order chronologically matching the on-chain history hash chain
      const ordered: AnswerHistoryEntry[] = [];
      let prev: Hex = zeroHash;
      while (pending.length) {
        const idx = pending.findIndex(
          (entry) =>
            keccak256(
              encodePacked(
                ["bytes32", "bytes32", "uint256", "address", "bool"],
                [prev, entry.answer, BigInt(entry.bond), entry.user, entry.isCommitment],
              ),
            ) === entry.historyHash,
        );
        if (idx < 0) break;
        const [entry] = pending.splice(idx, 1);
        ordered.push(entry);
        prev = entry.historyHash;
        if (prev === market.historyHash) break;
      }
      answers = ordered.length ? ordered : pending;
    } catch {
      answers = [];
    }
  }

  return { market, answers };
}

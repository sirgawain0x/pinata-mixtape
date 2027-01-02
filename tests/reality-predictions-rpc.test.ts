
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  encodePacked,
  keccak256,
  parseAbiItem,
  toHex,
  zeroHash,
  type Hex,
} from "viem";
import { GET as listRoute } from "../app/api/predictions/route";
import { GET as detailRoute } from "../app/api/predictions/[id]/route";
import { LOG_CHUNK_BLOCKS, readBoundedLogs } from "../lib/bounded-rpc-logs";
import { REALITY_ERC20_ABI, REALITY_USDC_ADDRESS, REALITY_KLEROS_USDC_ARBITRATOR } from "../lib/reality-predictions";

const id = ("0x" + "11".repeat(32)) as Hex;
const oldTx = ("0x" + "ab".repeat(32)) as Hex;
const nextTx = ("0x" + "dc".repeat(32)) as Hex;
const blockHash = ("0x" + "01".repeat(32)) as Hex;
const signer = "0x1111111111111111111111111111111111111111";
const head = BigInt(78_000_000);
const openingTs = 1_790_000_000;
const questionText = "Will the fixture complete?";
const templateId = BigInt(0);
const contentHash = keccak256(encodePacked(["uint256", "uint32", "string"], [templateId, openingTs, questionText]));
const questionEvent = parseAbiItem("event LogNewQuestion(bytes32 indexed question_id, address indexed user, uint256 template_id, string question, bytes32 indexed content_hash, address arbitrator, uint32 timeout, uint32 opening_ts, uint256 nonce, uint256 created)");
const answerEvent = parseAbiItem("event LogNewAnswer(bytes32 answer, bytes32 indexed question_id, bytes32 history_hash, address indexed user, uint256 bond, uint256 ts, bool is_commitment)");
const questionTopic = encodeEventTopics({ abi: [questionEvent] })[0];
const yes = toHex(1, { size: 32 });
const bond = BigInt(1000000);
const firstHash = keccak256(encodePacked(["bytes32", "bytes32", "uint256", "address", "bool"], [zeroHash, yes, bond, signer, false]));
const secondHash = keccak256(encodePacked(["bytes32", "bytes32", "uint256", "address", "bool"], [firstHash, zeroHash, bond * BigInt(2), signer, false]));

function logBase(block: bigint, tx: Hex) {
  return { address: REALITY_USDC_ADDRESS, blockNumber: toHex(block), blockHash,
    transactionHash: tx, transactionIndex: "0x0", logIndex: "0x0", removed: false };
}
const qlog = {
  ...logBase(head - BigInt(30_000), oldTx),
  topics: encodeEventTopics({ abi: [questionEvent], args: { question_id: id, user: signer, content_hash: contentHash } }),
  data: encodeAbiParameters(questionEvent.inputs.filter((input) => !("indexed" in input && input.indexed)), [templateId, questionText, REALITY_KLEROS_USDC_ARBITRATOR, 86400, openingTs, BigInt(0), BigInt(openingTs)]),
};
function answerLog(block: bigint, tx: Hex, answer: Hex, history: Hex, amount: bigint) {
  return {
    ...logBase(block, tx),
    topics: encodeEventTopics({ abi: [answerEvent], args: { question_id: id, user: signer } }),
    data: encodeAbiParameters(answerEvent.inputs.filter((input) => !("indexed" in input && input.indexed)), [answer, history, amount, BigInt(openingTs), false]),
  };
}
const first = answerLog(head - BigInt(20_000), oldTx, yes, firstHash, bond);
const second = answerLog(head, nextTx, zeroHash, secondHash, bond * BigInt(2));

test("bounded scanner covers exact inclusive ranges, sorts and deduplicates, rejects incomplete scans", async () => {
  const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  const result = await readBoundedLogs(BigInt(100), BigInt(50_100), async (range) => {
    ranges.push(range);
    const a = { blockNumber: range.toBlock, transactionHash: "0xaa" + ranges.length, logIndex: 1 };
    return [a, { ...a }, { blockNumber: range.fromBlock, transactionHash: "0xbb" + ranges.length, logIndex: 0 }];
  });
  assert.equal(ranges.length, 7);
  assert.equal(ranges[0].fromBlock, BigInt(100));
  assert.equal(ranges.at(-1)!.toBlock, BigInt(50_100));
  for (let i = 0; i < ranges.length; i++) {
    assert.ok(ranges[i].toBlock - ranges[i].fromBlock + BigInt(1) <= LOG_CHUNK_BLOCKS);
    if (i) assert.equal(ranges[i].fromBlock, ranges[i - 1].toBlock + BigInt(1));
  }
  assert.equal(result.length, 14);
  assert.ok(result.every((r, i) => i === 0 || r.blockNumber! >= result[i - 1].blockNumber!));
  await assert.rejects(readBoundedLogs(BigInt(1), BigInt(50_002), async () => { throw new Error("must not call"); }), /bounded/);
  let attempts = 0;
  await assert.rejects(readBoundedLogs(BigInt(1), BigInt(16_000), async () => {
    if (++attempts === 2) throw new Error("chunk failed");
    return [];
  }), /chunk failed/);
  await assert.rejects(readBoundedLogs(BigInt(1), BigInt(2), async () => new Promise<never>(() => {}), 5), /timed out/);
});

test("actual list and detail endpoints keep every Alchemy log query within 8,000 blocks and reject partial answers", async (t) => {
  const env = ["ALCHEMY_RPC_URL", "GRAPH_STUDIO_CREATIVE_PLATFORM_URL"] as const;
  const saved = env.map((key) => process.env[key]);
  t.after(() => env.forEach((key, index) => {
    const value = saved[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  process.env.ALCHEMY_RPC_URL = "https://rpc.example/";
  delete process.env.GRAPH_STUDIO_CREATIVE_PLATFORM_URL;
  let failChunk = false;
  let incomplete = false;
  let indexed = false;
  const ranges: Array<{ begin: bigint; end: bigint; isQuestion: boolean }> = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const target = url instanceof Request ? url.url : String(url);
    const rpc = JSON.parse(String(init?.body ?? (url instanceof Request ? await url.text() : "")));
    if (target === "https://graph.example/") {
      assert.ok(indexed);
      if (rpc.query.includes("query Question(")) return Response.json({ data: { question: {
        id, contract: REALITY_USDC_ADDRESS, question: questionText, template_id: "0", created: String(openingTs),
      } } });
      return Response.json({ data: { answers: [
        { answer: yes, history_hash: firstHash, answerer: signer, bond: String(bond), created: String(openingTs), is_commitment: false },
        { answer: zeroHash, history_hash: secondHash, answerer: signer, bond: String(bond * BigInt(2)), created: String(openingTs), is_commitment: false },
      ] } });
    }
    assert.equal(target, "https://rpc.example/");
    let result: unknown;
    if (rpc.method === "eth_blockNumber") result = toHex(head);
    else if (rpc.method === "eth_call") {
      result = encodeFunctionResult({
        abi: REALITY_ERC20_ABI, functionName: "questions",
        result: [contentHash, REALITY_KLEROS_USDC_ARBITRATOR, openingTs, 86400, openingTs + 86400, false,
          BigInt(0), zeroHash, secondHash, bond * BigInt(2), bond],
      });
    } else {
      assert.equal(rpc.method, "eth_getLogs");
      const params = rpc.params[0];
      const begin = BigInt(params.fromBlock);
      const end = BigInt(params.toBlock);
      assert.ok(end - begin + BigInt(1) <= BigInt(8000), "oversized RPC request");
      const isQuestion = params.topics[0] === questionTopic;
      ranges.push({ begin, end, isQuestion });
      if (failChunk && ranges.length === 2) {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "RPC failed" } });
      }
      const candidates = isQuestion ? [qlog] : incomplete ? [second] : [first, second];
      result = candidates.filter((l) => BigInt(l.blockNumber) >= begin && BigInt(l.blockNumber) <= end);
    }
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  });
  const request = () => new Request("https://example.com/app/api/predictions");
  const ctx = { params: Promise.resolve({ id }) };
  const list = await listRoute(request());
  assert.equal(list.status, 200);
  assert.equal((await list.json()).markets.length, 1);
  assert.equal(ranges.length, 6);
  assert.ok(ranges.every((r) => r.isQuestion));
  ranges.length = 0;
  const detail = await detailRoute(request(), ctx);
  const detailData = await detail.json();
  assert.equal(detail.status, 200);
  assert.equal(detailData.historyComplete, true);
  assert.deepEqual(detailData.answers.map((a: { historyHash: string }) => a.historyHash), [firstHash, secondHash]);
  assert.equal(ranges.filter((r) => r.isQuestion).length, 7);
  assert.equal(ranges.filter((r) => !r.isQuestion).length, 7);
  incomplete = true;
  const partial = await detailRoute(request(), ctx);
  assert.equal(partial.status, 200);
  const partialData = await partial.json();
  assert.equal(partialData.historyComplete, false);
  assert.deepEqual(partialData.answers, []);
  ranges.length = 0;
  failChunk = true;
  const failed = await listRoute(request());
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).available, false);
  assert.equal(ranges.length, 2);
  failChunk = false;
  indexed = true;
  process.env.GRAPH_STUDIO_CREATIVE_PLATFORM_URL = "https://graph.example/";
  ranges.length = 0;
  const indexedDetail = await detailRoute(request(), ctx);
  assert.equal(indexedDetail.status, 200);
  assert.equal((await indexedDetail.json()).historyComplete, true);
  assert.equal(ranges.length, 0, "valid indexed history avoids log scanning");
});

test("list route isolates per-market hydration failures while preserving 503 on total failure and detail errors", async (t) => {
  const env = ["ALCHEMY_RPC_URL", "GRAPH_STUDIO_CREATIVE_PLATFORM_URL"] as const;
  const saved = env.map((key) => process.env[key]);
  t.after(() => env.forEach((key, index) => {
    const value = saved[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  process.env.ALCHEMY_RPC_URL = "https://rpc.example/";
  delete process.env.GRAPH_STUDIO_CREATIVE_PLATFORM_URL;

  const id2 = ("0x" + "22".repeat(32)) as Hex;
  const q2Text = "Will the second fixture complete?";
  const contentHash2 = keccak256(encodePacked(["uint256", "uint32", "string"], [templateId, openingTs, q2Text]));
  const nonIndexedQuestionInputs = questionEvent.inputs.filter((input) => !("indexed" in input && input.indexed));
  const qlog2 = {
    ...logBase(head - BigInt(10_000), nextTx),
    topics: encodeEventTopics({ abi: [questionEvent], args: { question_id: id2, user: signer, content_hash: contentHash2 } }),
    data: encodeAbiParameters(nonIndexedQuestionInputs, [templateId, q2Text, REALITY_KLEROS_USDC_ARBITRATOR, 86400, openingTs, BigInt(0), BigInt(openingTs)]),
  };
  const badMetaLog2 = {
    ...qlog2,
    data: encodeAbiParameters(nonIndexedQuestionInputs, [templateId, "Mismatched question text?", REALITY_KLEROS_USDC_ARBITRATOR, 86400, openingTs, BigInt(0), BigInt(openingTs)]),
  };

  let failId1 = false;
  let failId2 = false;
  let useBadMeta = false;
  let logRequests = 0;

  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const target = url instanceof Request ? url.url : String(url);
    const rpc = JSON.parse(String(init?.body ?? (url instanceof Request ? await url.text() : "")));
    assert.equal(target, "https://rpc.example/");
    if (rpc.method === "eth_blockNumber") {
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: toHex(head) });
    }
    if (rpc.method === "eth_call") {
      const callData = String(rpc.params?.[0]?.data ?? "").toLowerCase();
      const isSecond = callData.endsWith(id2.slice(2).toLowerCase());
      if ((isSecond && failId2) || (!isSecond && failId1)) {
        return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32005, message: "Rate limited" } });
      }
      const result = encodeFunctionResult({
        abi: REALITY_ERC20_ABI,
        functionName: "questions",
        result: [
          isSecond ? contentHash2 : contentHash,
          REALITY_KLEROS_USDC_ARBITRATOR,
          openingTs,
          86400,
          openingTs + 86400,
          false,
          BigInt(0),
          zeroHash,
          zeroHash,
          BigInt(0),
          bond,
        ],
      });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    }
    assert.equal(rpc.method, "eth_getLogs");
    logRequests += 1;
    const params = rpc.params[0];
    const begin = BigInt(params.fromBlock);
    const end = BigInt(params.toBlock);
    const candidates = [qlog, useBadMeta ? badMetaLog2 : qlog2];
    const result = candidates.filter((l) => BigInt(l.blockNumber) >= begin && BigInt(l.blockNumber) <= end);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  });

  const request = () => new Request("https://example.com/app/api/predictions");

  // 1. Partial per-market questions RPC failure keeps the remaining market accessible (HTTP 200).
  failId1 = false;
  failId2 = true;
  useBadMeta = false;
  logRequests = 0;
  const partialRpcRes = await listRoute(request());
  assert.equal(partialRpcRes.status, 200);
  const partialRpcBody = (await partialRpcRes.json()) as {
    available: boolean;
    source: string;
    markets: Array<{ id: string }>;
  };
  assert.equal(partialRpcBody.available, true);
  assert.equal(partialRpcBody.source, "rpc");
  assert.deepEqual(partialRpcBody.markets.map((m) => m.id), [id]);

  // 2. Malformed creation metadata on one market drops only that market without extra fallback scans.
  failId1 = false;
  failId2 = false;
  useBadMeta = true;
  logRequests = 0;
  const badMetaRes = await listRoute(request());
  assert.equal(badMetaRes.status, 200);
  const badMetaBody = (await badMetaRes.json()) as {
    available: boolean;
    source: string;
    markets: Array<{ id: string }>;
  };
  assert.equal(badMetaBody.available, true);
  assert.equal(badMetaBody.source, "rpc");
  assert.deepEqual(badMetaBody.markets.map((m) => m.id), [id]);
  assert.equal(logRequests, 6);

  // 3. Total per-market questions RPC failure returns HTTP 503 instead of a misleading empty list.
  failId1 = true;
  failId2 = true;
  useBadMeta = false;
  const totalFailRes = await listRoute(request());
  assert.equal(totalFailRes.status, 503);
  const totalFailBody = (await totalFailRes.json()) as {
    available: boolean;
    source: string;
    markets: Array<{ id: string }>;
  };
  assert.equal(totalFailBody.available, false);
  assert.equal(totalFailBody.source, "rpc");
  assert.deepEqual(totalFailBody.markets, []);

  // 4. Detail route still returns explicit HTTP 503 (not 404) when its questions read fails.
  const detailFailRes = await detailRoute(request(), { params: Promise.resolve({ id: id2 }) });
  assert.equal(detailFailRes.status, 503);
});


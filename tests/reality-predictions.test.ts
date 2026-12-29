import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { decodeFunctionData, zeroHash, type Address, type PublicClient } from "viem";
import {
  buildClaimWinningsParams,
  buildCreateQuestionCalls,
  buildRealityDappQuestionUrl,
  buildSubmitAnswerCalls,
  decodeAnswerLabel,
  decodeRealityQuestionText,
  encodeAnswerBytes32,
  encodeRealityQuestionText,
  formatSelfContainedQuestionText,
  formatUsdcUnits,
  formatUtcDeadline,
  getRealityMarketLifecycle,
  getRealityUsdcArbitrator,
  minBondRequired,
  NO_ANSWER_HEX,
  parseUsdcInput,
  REALITY_ERC20_ABI,
  REALITY_KLEROS_LEGACY_PRECOG,
  REALITY_KLEROS_USDC_ARBITRATOR,
  REALITY_USDC_ADDRESS,
  USDC_BOND_TIERS,
  YES_ANSWER_HEX,
} from "../lib/reality-predictions";
import { ERC20_ABI, USDC_ADDRESS } from "../lib/tokens";

const savedArbitrator = process.env.NEXT_PUBLIC_REALITY_USDC_ARBITRATOR;
const userAddress = "0x1111111111111111111111111111111111111111" as Address;

afterEach(() => {
  if (savedArbitrator === undefined) delete process.env.NEXT_PUBLIC_REALITY_USDC_ARBITRATOR;
  else process.env.NEXT_PUBLIC_REALITY_USDC_ARBITRATOR = savedArbitrator;
});

test("defaults to Base Kleros General Policy USDC arbitrator and blocks legacy Precog proxy", () => {
  delete process.env.NEXT_PUBLIC_REALITY_USDC_ARBITRATOR;
  assert.equal(getRealityUsdcArbitrator(), REALITY_KLEROS_USDC_ARBITRATOR);

  process.env.NEXT_PUBLIC_REALITY_USDC_ARBITRATOR = REALITY_KLEROS_LEGACY_PRECOG;
  assert.throws(() => getRealityUsdcArbitrator(), /Legacy ETH or invalid arbitrator/);
});

test("USDC parsing, formatting, and bond tier minimums use 6 decimals", () => {
  assert.equal(parseUsdcInput("1"), BigInt(1_000_000));
  assert.equal(parseUsdcInput("10.5"), BigInt(10_500_000));
  assert.equal(formatUsdcUnits(BigInt(100_000_000)), "100");
  assert.throws(() => parseUsdcInput("1.1234567"));
  assert.throws(() => parseUsdcInput("-5"));

  assert.deepEqual(
    USDC_BOND_TIERS.map((t) => [t.id, t.minBondUnits]),
    [
      ["casual", BigInt(1_000_000)],
      ["creator", BigInt(10_000_000)],
      ["brand", BigInt(100_000_000)],
    ],
  );
  assert.equal(minBondRequired(BigInt(10_000_000), BigInt(0)), BigInt(10_000_000));
  assert.equal(minBondRequired(BigInt(10_000_000), BigInt(10_000_000)), BigInt(20_000_000));
});

test("encodes and decodes Reality.eth bool and single-select questions and answers", () => {
  const boolEncoded = encodeRealityQuestionText({
    type: "bool",
    title: "Will Mixtape hit 50 playlists this week?",
    category: "mixtape",
    language: "en",
  });
  assert.equal(boolEncoded.templateId, 0);
  const boolDecoded = decodeRealityQuestionText(boolEncoded.questionText, boolEncoded.templateId);
  assert.equal(boolDecoded.title, "Will Mixtape hit 50 playlists this week?");
  assert.equal(boolDecoded.category, "mixtape");
  assert.deepEqual(boolDecoded.outcomes, ["Yes", "No"]);
  assert.equal(encodeAnswerBytes32("bool", "true"), YES_ANSWER_HEX);
  assert.equal(encodeAnswerBytes32("bool", "false"), NO_ANSWER_HEX);
  assert.equal(decodeAnswerLabel(YES_ANSWER_HEX, "bool", ["Yes", "No"]), "Yes");
  assert.equal(decodeAnswerLabel(NO_ANSWER_HEX, "bool", ["Yes", "No"]), "No");

  const selectEncoded = encodeRealityQuestionText({
    type: "single-select",
    title: "Top genre this Friday?",
    outcomes: ["French House", "Afrobeats", "Ambient"],
    category: "mixtape",
  });
  assert.equal(selectEncoded.templateId, 2);
  const selectDecoded = decodeRealityQuestionText(
    selectEncoded.questionText,
    selectEncoded.templateId,
  );
  assert.deepEqual(selectDecoded.outcomes, ["French House", "Afrobeats", "Ambient"]);
  const answerHex = encodeAnswerBytes32("single-select", "1");
  assert.equal(decodeAnswerLabel(answerHex, "single-select", selectDecoded.outcomes), "Afrobeats");
});

test("buildCreateQuestionCalls encodes askQuestionWithMinBondERC20 and verifies Kleros proxy", async () => {
  delete process.env.NEXT_PUBLIC_REALITY_USDC_ARBITRATOR;
  const mockClient = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "realitio") return REALITY_USDC_ADDRESS;
      if (functionName === "arbitrator_question_fees") return BigInt(0);
      if (functionName === "balanceOf") return BigInt(0);
      if (functionName === "allowance") return BigInt(0);
      return BigInt(0);
    },
  } as unknown as Pick<PublicClient, "readContract">;

  const { calls, arbitrator } = await buildCreateQuestionCalls(mockClient, userAddress, {
    templateId: 0,
    questionText: "Test?\u241fmixtape\u241fen",
    timeout: 86_400,
    openingTs: 0,
    nonce: BigInt(42),
    minBond: BigInt(1_000_000),
    bounty: BigInt(0),
  });

  assert.equal(arbitrator, REALITY_KLEROS_USDC_ARBITRATOR);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, REALITY_USDC_ADDRESS);
  const decoded = decodeFunctionData({ abi: REALITY_ERC20_ABI, data: calls[0].data! });
  assert.equal(decoded.functionName, "askQuestionWithMinBondERC20");
  assert.deepEqual(decoded.args, [
    BigInt(0),
    "Test?\u241fmixtape\u241fen",
    REALITY_KLEROS_USDC_ARBITRATOR,
    86_400,
    0,
    BigInt(42),
    BigInt(1_000_000),
    BigInt(0),
  ]);
});

test("buildSubmitAnswerCalls batches only USDC shortfall approval before submitAnswerERC20", async () => {
  const mockClient = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "balanceOf") return BigInt(250_000);
      if (functionName === "allowance") return BigInt(0);
      return BigInt(0);
    },
  } as unknown as Pick<PublicClient, "readContract">;

  const calls = await buildSubmitAnswerCalls(mockClient, userAddress, {
    questionId: zeroHash,
    answer: YES_ANSWER_HEX,
    maxPrevious: BigInt(0),
    bond: BigInt(1_000_000),
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].to, USDC_ADDRESS);
  const approve = decodeFunctionData({ abi: ERC20_ABI, data: calls[0].data! });
  assert.equal(approve.functionName, "approve");
  assert.deepEqual(approve.args, [REALITY_USDC_ADDRESS, BigInt(750_000)]);

  assert.equal(calls[1].to, REALITY_USDC_ADDRESS);
  const submit = decodeFunctionData({ abi: REALITY_ERC20_ABI, data: calls[1].data! });
  assert.equal(submit.functionName, "submitAnswerERC20");
  assert.deepEqual(submit.args, [zeroHash, YES_ANSWER_HEX, BigInt(0), BigInt(1_000_000)]);
});

test("formatSelfContainedQuestionText embeds reference URL and exact UTC deadline idempotently", () => {
  const jan1_2027_utc = Date.UTC(2027, 0, 1, 0, 0, 0) / 1000;
  assert.equal(formatUtcDeadline(jan1_2027_utc), "January 1, 2027, 00:00 UTC");

  const formatted = formatSelfContainedQuestionText({
    title: "Will this video have at least 3 comments on Creative TV?",
    sourceUrl: "https://tv.creativeplatform.xyz/discover/test-video",
    deadlineUnixSeconds: jan1_2027_utc,
  });
  assert.equal(
    formatted,
    "Will this video have at least 3 comments on Creative TV (https://tv.creativeplatform.xyz/discover/test-video) before January 1, 2027, 00:00 UTC?",
  );

  // Calling twice does not duplicate the link or UTC deadline.
  assert.equal(
    formatSelfContainedQuestionText({
      title: formatted,
      sourceUrl: "https://tv.creativeplatform.xyz/discover/test-video",
      deadlineUnixSeconds: jan1_2027_utc,
    }),
    formatted,
  );

  // URL containing /utc/ must not suppress the deadline, and changing deadline replaces the old suffix.
  const withUtcUrl = formatSelfContainedQuestionText({
    title: "Will this video reach 10 comments?",
    sourceUrl: "https://example.com/utc/video",
    deadlineUnixSeconds: jan1_2027_utc,
  });
  assert.equal(
    withUtcUrl,
    "Will this video reach 10 comments (https://example.com/utc/video) before January 1, 2027, 00:00 UTC?",
  );

  const feb2_2027_utc = Date.UTC(2027, 1, 2, 12, 30, 0) / 1000;
  assert.equal(
    formatSelfContainedQuestionText({
      title: withUtcUrl,
      sourceUrl: "https://example.com/utc/video",
      deadlineUnixSeconds: feb2_2027_utc,
    }),
    "Will this video reach 10 comments (https://example.com/utc/video) before February 2, 2027, 12:30 UTC?",
  );

  assert.equal(
    formatSelfContainedQuestionText({
      title: "Will this video trend before Sunday UTC?",
      sourceUrl: "https://tv.creativeplatform.xyz/discover/test-video",
      deadlineUnixSeconds: jan1_2027_utc,
    }),
    "Will this video trend before Sunday UTC (https://tv.creativeplatform.xyz/discover/test-video) before January 1, 2027, 00:00 UTC?",
  );
});

test("getRealityMarketLifecycle uses finalize_ts and arbitration instead of opening_ts + timeout", () => {
  // Scheduled (before opening_ts): cannot answer yet.
  assert.deepEqual(
    getRealityMarketLifecycle({
      openingTs: 200_000,
      finalizeTs: 0,
      isPendingArbitration: false,
      nowSec: 100_000,
    }),
    {
      phase: "scheduled",
      canSubmitAnswer: false,
      isScheduled: true,
      isFinalizing: false,
      isPendingArbitration: false,
      isFinalized: false,
    },
  );

  // Unanswered >24h after opening_ts stays OPEN indefinitely.
  assert.equal(
    getRealityMarketLifecycle({
      openingTs: 1_000,
      finalizeTs: 0,
      isPendingArbitration: false,
      nowSec: 500_000,
    }).phase,
    "open",
  );
  assert.equal(
    getRealityMarketLifecycle({
      openingTs: 1_000,
      finalizeTs: 0,
      isPendingArbitration: false,
      nowSec: 500_000,
    }).canSubmitAnswer,
    true,
  );

  // Newer answer reset finalize_ts into the future (past opening_ts + timeout): still finalizing & challengeable.
  assert.equal(
    getRealityMarketLifecycle({
      openingTs: 1_000,
      finalizeTs: 600_000,
      isPendingArbitration: false,
      nowSec: 500_000,
    }).phase,
    "finalizing",
  );
  assert.equal(
    getRealityMarketLifecycle({
      openingTs: 1_000,
      finalizeTs: 600_000,
      isPendingArbitration: false,
      nowSec: 500_000,
    }).canSubmitAnswer,
    true,
  );

  // Pending arbitration overrides even an elapsed finalize_ts.
  assert.deepEqual(
    getRealityMarketLifecycle({
      openingTs: 1_000,
      finalizeTs: 2_000,
      isPendingArbitration: true,
      nowSec: 500_000,
    }),
    {
      phase: "arbitration",
      canSubmitAnswer: false,
      isScheduled: false,
      isFinalizing: false,
      isPendingArbitration: true,
      isFinalized: false,
    },
  );

  // Elapsed finalize_ts without arbitration is finalized.
  assert.equal(
    getRealityMarketLifecycle({
      openingTs: 1_000,
      finalizeTs: 400_000,
      isPendingArbitration: false,
      nowSec: 500_000,
    }).phase,
    "finalized",
  );
});

test("formats Reality.eth Base USDC question URL and claimWinnings params in reverse order", () => {
  assert.equal(
    buildRealityDappQuestionUrl(zeroHash),
    `https://reality.eth.link/app/index.html#!/network/8453/contract/${REALITY_USDC_ADDRESS}/question/${REALITY_USDC_ADDRESS}-${zeroHash}`,
  );

  const params = buildClaimWinningsParams([
    {
      answer: NO_ANSWER_HEX,
      historyHash: "0x0000000000000000000000000000000000000000000000000000000000000001",
      user: userAddress,
      bond: "1000000",
      ts: 1,
      isCommitment: false,
    },
    {
      answer: YES_ANSWER_HEX,
      historyHash: "0x0000000000000000000000000000000000000000000000000000000000000002",
      user: userAddress,
      bond: "2000000",
      ts: 2,
      isCommitment: false,
    },
  ]);

  assert.deepEqual(params.bonds, [BigInt(2_000_000), BigInt(1_000_000)]);
  assert.deepEqual(params.historyHashes, [
    "0x0000000000000000000000000000000000000000000000000000000000000001",
    zeroHash,
  ]);
});

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { isAiGatewayConfigured } from "../lib/ai-gateway";
import {
  callHermesMixtapeChat,
  HERMES_CHAT_TIMEOUT_MS,
  isHermesMixtapeConfigured,
  MUSICBRAINZ_ENRICH_TIMEOUT_MS,
  YOUTUBE_RESOLVE_TIMEOUT_MS,
} from "../lib/hermes-mixtape";
import { AI_GATEWAY_TIMEOUT_MS } from "../lib/playlist-agent";

const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;

afterEach(() => {
  process.env = { ...savedEnv };
  globalThis.fetch = savedFetch;
});

test("isHermesMixtapeConfigured and isAiGatewayConfigured respond to HERMES_API_KEY", () => {
  delete process.env.HERMES_API_KEY;
  delete process.env.AI_GATEWAY_API_KEY;
  delete process.env.VERCEL_OIDC_TOKEN;
  delete process.env.VERCEL;
  assert.equal(isHermesMixtapeConfigured(), false);
  assert.equal(isAiGatewayConfigured(), false);

  process.env.HERMES_API_KEY = "hermes-test-key";
  assert.equal(isHermesMixtapeConfigured(), true);
  assert.equal(isAiGatewayConfigured(), true);
});

test("callHermesMixtapeChat hits /p/mixtape-agent/v1/chat/completions with model mixtape-agent", async () => {
  process.env.HERMES_API_KEY = "hermes-test-key";
  process.env.HERMES_SWARM_URL = "https://swarm.example.com/";

  let capturedUrl = "";
  let capturedAuth = "";
  let capturedBody: Record<string, unknown> = {};

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    capturedAuth = headers.Authorization ?? "";
    capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        model: "mixtape-agent",
        choices: [{ message: { content: "Curated 3 tracks on Base." } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as unknown as typeof fetch;

  const res = await callHermesMixtapeChat(
    [{ role: "user", content: "Curate chillwave" }],
    { user: "creator:0xabc" },
  );
  assert.equal(capturedUrl, "https://swarm.example.com/p/mixtape-agent/v1/chat/completions");
  assert.equal(capturedAuth, "Bearer hermes-test-key");
  assert.equal(capturedBody.model, "mixtape-agent");
  assert.equal(capturedBody.user, "creator:0xabc");
  assert.equal(res.model, "mixtape-agent");
  assert.equal(res.content, "Curated 3 tracks on Base.");
});

test("agent latency budget constants match production SLA", () => {
  assert.equal(HERMES_CHAT_TIMEOUT_MS, 20_000);
  assert.equal(AI_GATEWAY_TIMEOUT_MS, 15_000);
  assert.equal(YOUTUBE_RESOLVE_TIMEOUT_MS, 7_000);
  assert.equal(MUSICBRAINZ_ENRICH_TIMEOUT_MS, 3_000);
});

test("callHermesMixtapeChat aborts stalled requests at timeoutMs", async () => {
  process.env.HERMES_API_KEY = "hermes-test-key";
  process.env.HERMES_SWARM_URL = "https://swarm.example.com";

  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => {
        reject(new Error("timeoutMs did not abort stalled fetch"));
      }, 500);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    })) as unknown as typeof fetch;

  await assert.rejects(
    () => callHermesMixtapeChat([{ role: "user", content: "Slow query" }], { timeoutMs: 30 }),
    (err: unknown) => {
      const name = (err as Error)?.name;
      return name === "TimeoutError" || name === "AbortError";
    },
  );
});

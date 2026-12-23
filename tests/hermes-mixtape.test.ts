import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { isAiGatewayConfigured } from "../lib/ai-gateway";
import {
  callHermesMixtapeChat,
  HERMES_CHAT_TIMEOUT_MS,
  isHermesMixtapeConfigured,
  MUSICBRAINZ_ENRICH_TIMEOUT_MS,
  resolveSongQueriesYouTubeFirst,
  YOUTUBE_RESOLVE_TIMEOUT_MS,
} from "../lib/hermes-mixtape";
import { searchMusicBrainzRecordings } from "../lib/musicbrainz";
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

test("resolveSongQueriesYouTubeFirst keeps all tracks in parallel even when MusicBrainz fails", async () => {
  const start = Date.now();
  const { tracks, resolvedIds } = await resolveSongQueriesYouTubeFirst(
    [
      { title: "Music Sounds Better With You", artist: "Stardust" },
      { title: "One More Time", artist: "Daft Punk" },
    ],
    undefined,
    {
      findYoutubeVideo: async ({ title }) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (title.includes("Stardust") || title.includes("Music Sounds Better")) {
          return {
            kind: "video",
            videoId: "FQlAEiCb8m0",
            watchUrl: "https://www.youtube.com/watch?v=FQlAEiCb8m0",
          };
        }
        return {
          kind: "video",
          videoId: "FGBhQbmPwH8",
          watchUrl: "https://www.youtube.com/watch?v=FGBhQbmPwH8",
        };
      },
      searchMusicBrainz: async ({ title }) => {
        if (title?.includes("One More Time")) {
          throw new Error("MusicBrainz unavailable");
        }
        return { query: title ?? "", recordings: [] };
      },
    },
  );
  const elapsedMs = Date.now() - start;

  assert.equal(tracks.length, 2);
  assert.deepEqual(resolvedIds, ["yt:FQlAEiCb8m0", "yt:FGBhQbmPwH8"]);
  assert.equal(tracks[0].youtubeUrl, "https://www.youtube.com/watch?v=FQlAEiCb8m0");
  assert.equal(tracks[1].youtubeUrl, "https://www.youtube.com/watch?v=FGBhQbmPwH8");
  assert.ok(elapsedMs < 75, `expected parallel YouTube resolution under 75ms, got ${elapsedMs}ms`);
});

test("searchMusicBrainzRecordings aborts immediately during rate-limit wait", async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ recordings: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;

  await searchMusicBrainzRecordings({ title: "Primer", artist: "Test" });

  const start = Date.now();
  await assert.rejects(
    () =>
      searchMusicBrainzRecordings({
        title: "Second",
        artist: "Test",
        signal: AbortSignal.timeout(40),
      }),
    (err: unknown) => {
      const name = (err as Error)?.name;
      return name === "TimeoutError" || name === "AbortError";
    },
  );
  const elapsedMs = Date.now() - start;
  assert.ok(elapsedMs < 250, `expected immediate abort during rate-limit wait, got ${elapsedMs}ms`);
});

test("AI Gateway and agent routes use unified resolver and top-of-POST deadlines", () => {
  const root = process.cwd();
  const agentSrc = fs.readFileSync(path.join(root, "lib", "playlist-agent.ts"), "utf8");
  assert.match(agentSrc, /resolveSongQueriesYouTubeFirst/);
  assert.equal(agentSrc.includes("findRecordings"), false);
  assert.equal(agentSrc.includes("findRecordingListeningLink"), false);

  for (const rel of [
    path.join("app", "api", "agent", "chat", "route.ts"),
    path.join("app", "api", "agent", "create-playlist", "route.ts"),
  ]) {
    const src = fs.readFileSync(path.join(root, rel), "utf8");
    const signalIdx = src.indexOf("const overallSignal =");
    const creatorIdx = src.indexOf("getCurrentCreator()");
    assert.ok(signalIdx !== -1 && creatorIdx !== -1 && signalIdx < creatorIdx, `${rel} must construct overallSignal before getCurrentCreator()`);
    const seedIdx = src.indexOf("seedMixes()");
    if (seedIdx !== -1) {
      assert.ok(signalIdx < seedIdx, `${rel} must construct overallSignal before seedMixes()`);
    }
  }
});

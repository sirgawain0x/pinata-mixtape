import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createMixtapeMcpServer,
  DEFAULT_MIXTAPE_API_BASE,
  DEFAULT_MIXTAPE_APP_URL,
} from "../mcp-server";

const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
});

async function connectClient(fetchFn: typeof fetch, options?: { apiBase?: string; appUrl?: string }) {
  const server = createMixtapeMcpServer({ ...options, fetchFn });
  const client = new Client({ name: "mixtape-mcp-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

function parseToolText(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  assert.ok(Array.isArray(result.content), "expected content array");
  const first = result.content[0];
  assert.ok(first && first.type === "text", "expected text content");
  return JSON.parse(first.text);
}

test("listTools advertises valid JSON Schema objects for implemented read-only tools", async () => {
  const { client, close } = await connectClient(async () => {
    throw new Error("fetch should not be called during tools/list");
  });
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "get_creator",
      "get_mix",
      "get_track_metadata",
      "list_mixes",
      "list_stations",
      "search_tracks",
    ]);

    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} inputSchema.type`);
      assert.equal(typeof tool.inputSchema.properties, "object", `${tool.name} inputSchema.properties`);
      assert.equal("$schema" in tool.inputSchema, false, `${tool.name} should omit $schema`);
    }

    const searchTool = tools.find((t) => t.name === "search_tracks");
    assert.ok(searchTool);
    assert.deepEqual(searchTool.inputSchema.required, ["query"]);
  } finally {
    await close();
  }
});

test("search_tracks uses /app/api default base, unwraps { songs, mixes }, and emits /songs and /m URLs", async () => {
  delete process.env.MIXTAPE_API_BASE;
  delete process.env.MIXTAPE_APP_URL;

  const requestedUrls: string[] = [];
  const { client, close } = await connectClient(async (input) => {
    requestedUrls.push(String(input));
    return new Response(
      JSON.stringify({
        songs: [
          {
            id: 42,
            title: "Midnight Tape",
            artist: "DJ Orbit",
            albumTitle: "Late Hours",
            duration: "3:45",
            durationSeconds: 225,
            releaseYear: "2025",
            moodTags: ["chill", "late-night"],
            sceneTags: ["drive"],
          },
          {
            id: 43,
            title: "Second Track",
            artist: "DJ Orbit",
          },
        ],
        mixes: [
          {
            id: 7,
            slug: "late-night-tape",
            title: "Late Night Tape",
            creators: ["DJ Orbit"],
            genre: "Lo-Fi",
            vibe: "Chill",
            description: "Smooth cuts",
            tracks: [{ songId: 42 }],
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });

  try {
    const res = await client.callTool({
      name: "search_tracks",
      arguments: { query: "orbit", limit: 1 },
    });
    assert.equal(res.isError, undefined);
    assert.deepEqual(requestedUrls, [`${DEFAULT_MIXTAPE_API_BASE}/search?q=orbit`]);

    const body = parseToolText(res) as {
      query: string;
      results: Array<{ id: number; albumTitle: string; moodTags: string[]; playUrl: string }>;
      mixes: Array<{ id: number; slug: string; trackCount: number; playUrl: string }>;
    };
    assert.equal(body.query, "orbit");
    assert.equal(body.results.length, 1);
    assert.equal(body.results[0].id, 42);
    assert.equal(body.results[0].albumTitle, "Late Hours");
    assert.deepEqual(body.results[0].moodTags, ["chill", "late-night"]);
    assert.equal(body.results[0].playUrl, `${DEFAULT_MIXTAPE_APP_URL}/songs/42`);

    assert.equal(body.mixes.length, 1);
    assert.equal(body.mixes[0].trackCount, 1);
    assert.equal(body.mixes[0].playUrl, `${DEFAULT_MIXTAPE_APP_URL}/m/late-night-tape`);
  } finally {
    await close();
  }
});

test("get_track_metadata unwraps { song } envelope and returns song metadata with /songs/:id URL", async () => {
  const requestedUrls: string[] = [];
  const { client, close } = await connectClient(
    async (input) => {
      requestedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          song: {
            id: 99,
            title: "Solar Flare",
            artist: "Nova",
            albumTitle: "Helios",
            releaseYear: "2026",
            duration: "4:12",
            durationSeconds: 252,
            bpm: "118",
            moodTags: ["uplifting"],
            sceneTags: ["rooftop"],
            audioUrl: "https://cdn.example/solar.mp3",
            mixCount: 2,
            mixIds: [1, 5],
            isCurated: true,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    { apiBase: "https://mixtape.example/app/api/", appUrl: "https://mixtape.example/app/" }
  );

  try {
    const res = await client.callTool({
      name: "get_track_metadata",
      arguments: { trackId: "99" },
    });
    assert.equal(res.isError, undefined);
    assert.deepEqual(requestedUrls, ["https://mixtape.example/app/api/songs/99"]);

    const body = parseToolText(res) as Record<string, unknown>;
    assert.equal(body.id, 99);
    assert.equal(body.title, "Solar Flare");
    assert.equal(body.albumTitle, "Helios");
    assert.deepEqual(body.moodTags, ["uplifting"]);
    assert.equal(body.audioUrl, "https://cdn.example/solar.mp3");
    assert.equal(body.playUrl, "https://mixtape.example/app/songs/99");
  } finally {
    await close();
  }
});

test("get_creator validates positive numeric creatorId and unwraps { creator }", async () => {
  const requestedUrls: string[] = [];
  const { client, close } = await connectClient(async (input) => {
    requestedUrls.push(String(input));
    return new Response(
      JSON.stringify({
        creator: {
          id: 12,
          displayName: "DJ Sol",
          walletAddress: "0x1234567890abcdef1234567890abcdef12345678",
          meTokenAddress: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
          avatarUrl: "https://cdn.example/avatar.png",
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });

  try {
    const invalid = await client.callTool({
      name: "get_creator",
      arguments: { creatorId: "0x1234" },
    });
    assert.equal(invalid.isError, true);
    assert.equal(requestedUrls.length, 0);

    const valid = await client.callTool({
      name: "get_creator",
      arguments: { creatorId: 12 },
    });
    assert.equal(valid.isError, undefined);
    assert.deepEqual(requestedUrls, [`${DEFAULT_MIXTAPE_API_BASE}/creators/12`]);

    const body = parseToolText(valid) as Record<string, unknown>;
    assert.equal(body.id, 12);
    assert.equal(body.displayName, "DJ Sol");
    assert.equal(body.walletAddress, "0x1234567890abcdef1234567890abcdef12345678");
    assert.equal(body.meTokenAddress, "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
  } finally {
    await close();
  }
});

test("list_mixes, get_mix, and list_stations unwrap API envelopes and emit canonical routes", async () => {
  const { client, close } = await connectClient(async (input) => {
    const url = String(input);
    if (url.endsWith("/mixes?q=jazz")) {
      return new Response(
        JSON.stringify({
          mixes: [
            { id: 3, slug: "jazz-crate", title: "Jazz Crate", tracks: [{ songId: 10 }] },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.endsWith("/mixes/3")) {
      return new Response(
        JSON.stringify({
          mix: {
            id: 3,
            slug: "jazz-crate",
            title: "Jazz Crate",
            tracks: [{ songId: 10, title: "Blue Note", artist: "Trio" }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.endsWith("/stations")) {
      return new Response(
        JSON.stringify({
          stations: [
            { id: 5, creatorId: 12, handle: "chones", name: "Chones FM", tagline: "24/7 grooves" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not Found", { status: 404 });
  });

  try {
    const mixesRes = parseToolText(
      await client.callTool({ name: "list_mixes", arguments: { query: "jazz" } })
    ) as { mixes: Array<{ playUrl: string }> };
    assert.equal(mixesRes.mixes[0].playUrl, `${DEFAULT_MIXTAPE_APP_URL}/m/jazz-crate`);

    const mixRes = parseToolText(
      await client.callTool({ name: "get_mix", arguments: { mixId: 3 } })
    ) as { playUrl: string; tracks: Array<{ playUrl: string }> };
    assert.equal(mixRes.playUrl, `${DEFAULT_MIXTAPE_APP_URL}/m/jazz-crate`);
    assert.equal(mixRes.tracks[0].playUrl, `${DEFAULT_MIXTAPE_APP_URL}/songs/10`);

    const stationsRes = parseToolText(
      await client.callTool({ name: "list_stations", arguments: {} })
    ) as { stations: Array<{ stationUrl: string }> };
    assert.equal(stationsRes.stations[0].stationUrl, `${DEFAULT_MIXTAPE_APP_URL}/s/chones`);
  } finally {
    await close();
  }
});

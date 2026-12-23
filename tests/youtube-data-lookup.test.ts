import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, mock } from "node:test";
import { findRecordingListeningLink } from "../lib/recording-discovery";
import { findMusicBrainzRecordingLink } from "../lib/musicbrainz";
import {
  buildYoutubeDataSearchQuery,
  findYoutubeVideoForRecording,
  parseYoutubeDurationSeconds,
  parseYoutubeSearchResponse,
  parseYoutubeTrackTitle,
  pickBestYoutubeSearchItem,
  scoreYoutubeSearchCandidate,
  searchYoutubeSongs,
} from "../lib/youtube-data-lookup-core";

test("buildYoutubeDataSearchQuery joins artist and title", () => {
  assert.equal(buildYoutubeDataSearchQuery("Song", "Artist"), "Artist Song");
});

test("parseYoutubeDurationSeconds reads ISO-8601 durations", () => {
  assert.equal(parseYoutubeDurationSeconds("PT4M13S"), 253);
  assert.equal(parseYoutubeDurationSeconds("PT1H2M3S"), 3723);
});

test("pickBestYoutubeSearchItem prefers artist match and rejects karaoke", () => {
  const items = [
    {
      id: { videoId: "karaoke12345" },
      snippet: { title: "Song — Karaoke Version", channelTitle: "Karaoke Hits" },
      contentDetails: { duration: "PT4M10S" },
    },
    {
      id: { videoId: "abcdEFGhijk" },
      snippet: { title: "Artist — Song (Official Video)", channelTitle: "ArtistVEVO" },
      contentDetails: { duration: "PT4M12S" },
    },
  ];
  const best = pickBestYoutubeSearchItem(items, "Artist", "Song", 252_000);
  assert.equal(best?.id?.videoId, "abcdEFGhijk");
});

test("scoreYoutubeSearchCandidate is exported for conservative ranking", () => {
  assert(scoreYoutubeSearchCandidate({ snippet: { title: "Artist Song", channelTitle: "Artist" } }, "Artist", "Song") >= 40);
});

test("findYoutubeVideoForRecording falls back without an API key", async () => {
  const previous = process.env.YOUTUBE_API_KEY;
  delete process.env.YOUTUBE_API_KEY;
  try {
    const result = await findYoutubeVideoForRecording({ title: "Song", artist: "Artist" });
    assert.equal(result.kind, "search_fallback");
    assert.match(result.searchUrl, /search_query=/);
  } finally {
    if (previous) process.env.YOUTUBE_API_KEY = previous;
  }
});

test("findYoutubeVideoForRecording parses a mocked search response", async () => {
  const previous = process.env.YOUTUBE_API_KEY;
  process.env.YOUTUBE_API_KEY = "test-key";
  const fetchMock = mock.method(globalThis, "fetch", async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/videos")) {
      assert.equal(url.searchParams.get("part"), "contentDetails");
      return Response.json({
        items: [{ id: "dQw4w9WgXcQ", contentDetails: { duration: "PT3M33S" } }],
      });
    }
    assert.equal(url.searchParams.get("part"), "snippet");
    const alternate = url.searchParams.get("q") === "Artist Other Song";
    return Response.json({
      items: [{
        id: { videoId: alternate ? "abcdEFGhijk" : "dQw4w9WgXcQ" },
        snippet: { title: alternate ? "Artist — Other Song" : "Artist — Song", channelTitle: "Artist" },
      }],
    });
  });
  try {
    const result = await findYoutubeVideoForRecording({
      musicbrainzId: "mb-test-1",
      title: "Song",
      artist: "Artist",
      durationMs: 213_000,
    });
    assert.equal(result.kind, "video");
    if (result.kind === "video") {
      assert.match(result.watchUrl, /watch\?v=dQw4w9WgXcQ/);
    }
    assert.equal(fetchMock.mock.callCount(), 2);
    const alternate = await findYoutubeVideoForRecording({
      musicbrainzId: "mb-test-1",
      title: "Other Song",
      artist: "Artist",
      durationMs: 213_000,
    });
    assert.equal(alternate.kind === "video" ? alternate.videoId : null, "abcdEFGhijk");
    assert.equal(fetchMock.mock.callCount(), 4);
  } finally {
    mock.restoreAll();
    if (previous) process.env.YOUTUBE_API_KEY = previous;
    else delete process.env.YOUTUBE_API_KEY;
  }
});

test("public recording lookups cannot spend YouTube API quota", async (t) => {
  const previous = process.env.YOUTUBE_API_KEY;
  process.env.YOUTUBE_API_KEY = "test-key";
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Public link lookup must not call YouTube");
  });
  try {
    const result = await findRecordingListeningLink({ title: "Song", artist: "Artist" });
    assert.match(result ?? "", /search_query=/);
    assert.equal(fetchMock.mock.callCount(), 0);
  } finally {
    if (previous) process.env.YOUTUBE_API_KEY = previous;
    else delete process.env.YOUTUBE_API_KEY;
  }
});

test("MusicBrainz link lookup skips catalog links and YouTube searches for a playable video", async (t) => {
  const catalogRelations = [
    { url: { resource: "https://open.spotify.com/track/6y0dZd4lh0Zd0dZd4lh0Zd" } },
    { url: { resource: "https://music.apple.com/us/album/example/123?i=456" } },
    { url: { resource: "https://www.youtube.com/results?search_query=Artist+Song" } },
  ];
  let includeVideo = true;
  t.mock.method(globalThis, "fetch", async () => Response.json({
    relations: includeVideo
      ? [...catalogRelations, { url: { resource: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } }]
      : catalogRelations,
  }));
  const id = "12345678-1234-1234-1234-123456789abc";
  assert.equal(await findMusicBrainzRecordingLink(id), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  includeVideo = false;
  assert.equal(await findMusicBrainzRecordingLink(id), undefined);
});

test("parseYoutubeSearchResponse normalizes arrays", () => {
  assert.equal(parseYoutubeSearchResponse({ items: [] }).length, 0);
  assert.equal(parseYoutubeSearchResponse(null).length, 0);
});

test("YOUTUBE_API_KEY stays out of client components", () => {
  const root = join(process.cwd(), "app");
  const offenders: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.(tsx|ts|jsx|js)$/.test(entry.name)) {
        const text = readFileSync(path, "utf8");
        if (text.includes("youtube-data-lookup-core")) offenders.push(path);
        if (text.includes("YOUTUBE_API_KEY")) offenders.push(path);
      }
    }
  }
  walk(root);
  assert.deepEqual(offenders, []);
});

test("parseYoutubeTrackTitle splits artist/title and strips official suffixes", () => {
  assert.deepEqual(
    parseYoutubeTrackTitle("Stardust - Music Sounds Better With You (Official Video)", "StardustVEVO"),
    { artist: "Stardust", title: "Music Sounds Better With You" }
  );
  assert.deepEqual(
    parseYoutubeTrackTitle("Teardrop (Official Audio)", "Massive Attack - Topic"),
    { artist: "Massive Attack", title: "Teardrop" }
  );
});

test("searchYoutubeSongs returns unconfigured cleanly without API key", async () => {
  const previous = process.env.YOUTUBE_API_KEY;
  delete process.env.YOUTUBE_API_KEY;
  try {
    const res = await searchYoutubeSongs("Daft Punk");
    assert.deepEqual(res, { results: [], configured: false });
  } finally {
    if (previous) process.env.YOUTUBE_API_KEY = previous;
  }
});

test("searchYoutubeSongs parses mocked YouTube search + duration response", async (t) => {
  const previous = process.env.YOUTUBE_API_KEY;
  process.env.YOUTUBE_API_KEY = "test-key";
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/videos")) {
      return Response.json({
        items: [{ id: "FQlAEiCb8m0", contentDetails: { duration: "PT4M21S" } }],
      });
    }
    return Response.json({
      items: [
        {
          id: { videoId: "FQlAEiCb8m0" },
          snippet: {
            title: "Stardust - Music Sounds Better With You (Official Video)",
            channelTitle: "StardustVEVO",
            thumbnails: { medium: { url: "https://i.ytimg.com/vi/FQlAEiCb8m0/mqdefault.jpg" } },
          },
        },
        {
          id: { videoId: "karaoke9999" },
          snippet: { title: "Music Sounds Better Karaoke Version", channelTitle: "Karaoke" },
        },
      ],
    });
  });
  try {
    const res = await searchYoutubeSongs("Stardust Music Sounds Better", { limit: 4 });
    assert.equal(res.configured, true);
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].videoId, "FQlAEiCb8m0");
    assert.equal(res.results[0].artist, "Stardust");
    assert.equal(res.results[0].title, "Music Sounds Better With You");
    assert.equal(res.results[0].duration, "4:21");
  } finally {
    if (previous) process.env.YOUTUBE_API_KEY = previous;
    else delete process.env.YOUTUBE_API_KEY;
  }
});

test("searchYoutubeSongs surfaces upstream errors and does not cache failed requests", async (t) => {
  const previous = process.env.YOUTUBE_API_KEY;
  process.env.YOUTUBE_API_KEY = "test-key";
  let callCount = 0;
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    callCount += 1;
    const url = new URL(input);
    if (callCount === 1) {
      return Response.json(
        { error: { code: 403, message: "Quota exceeded", errors: [{ reason: "quotaExceeded" }] } },
        { status: 403 }
      );
    }
    if (url.pathname.endsWith("/videos")) {
      return Response.json({
        items: [{ id: "u7K72X4eo_s", contentDetails: { duration: "PT5M31S" } }],
      });
    }
    return Response.json({
      items: [
        {
          id: { videoId: "u7K72X4eo_s" },
          snippet: { title: "Massive Attack - Teardrop", channelTitle: "MassiveAttackVEVO" },
        },
      ],
    });
  });
  try {
    const failed = await searchYoutubeSongs("Retry Query", { limit: 2 });
    assert.equal(failed.configured, true);
    assert.deepEqual(failed.results, []);
    assert.deepEqual(failed.upstreamError, { status: 403, reason: "quotaExceeded" });
    assert.equal(callCount, 1);

    const retried = await searchYoutubeSongs("Retry Query", { limit: 2 });
    assert.equal(retried.configured, true);
    assert.equal(retried.upstreamError, undefined);
    assert.equal(retried.results.length, 1);
    assert.equal(retried.results[0].videoId, "u7K72X4eo_s");
    assert.equal(callCount, 3);
  } finally {
    if (previous) process.env.YOUTUBE_API_KEY = previous;
    else delete process.env.YOUTUBE_API_KEY;
  }
});

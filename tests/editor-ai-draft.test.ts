import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCompactAiDraftPayload,
  MAX_AI_REQUEST_CHARS,
  mergeAiDraftIntoEditorState,
  type EditableMetadataField,
  type EditorFormSnapshot,
  type EditorFormTrack,
} from "../lib/editor-ai-draft";
import { playlistConversationSchema } from "../lib/playlist-agent";
import { mergePlaylistDraft } from "../lib/playlist-draft-merge";

function makeTrack(
  index: number,
  overrides: Partial<EditorFormTrack> = {}
): EditorFormTrack {
  return {
    title: `Track ${index} Title`,
    artist: `Artist ${index}`,
    releaseYear: "2025",
    releaseDate: "2025-05-01",
    albumTitle: `Album ${index}`,
    duration: "3:45",
    bpm: "118",
    energy: "warm",
    moodTags: ["chill", "sunset", "golden", "rooftop"],
    sceneTags: ["brunch", "patio", "summer"],
    youtubeUrl: `https://www.youtube.com/watch?v=vid${String(index).padStart(8, "0")}`,
    creativeTvUrl: "",
    listenUrl: `https://www.youtube.com/watch?v=vid${String(index).padStart(8, "0")}`,
    musicbrainzId: `yt:vid${String(index).padStart(8, "0")}`,
    musicbrainzUrl: `https://musicbrainz.org/search?query=Track+${index}+Artist+${index}`,
    embedSourceKind: "youtube",
    embedIframeUrl: `https://www.youtube.com/embed/vid${String(index).padStart(8, "0")}`,
    notes: "A longer curator note about transitions, warmth, and percussion texture.".repeat(2),
    origin: "manual",
    ...overrides,
  };
}

function emptySnapshot(overrides: Partial<EditorFormSnapshot> = {}): EditorFormSnapshot {
  return {
    title: "",
    description: "",
    genre: "",
    vibe: "",
    useCase: "",
    slug: "",
    creators: "",
    sourceUrl: "",
    djPersona: "Velvet Static",
    tracks: [],
    ...overrides,
  };
}

test("fill mode protects manual edits and tracks added while AI is in flight", () => {
  const manualTrack = makeTrack(1, { origin: "manual" });
  const liveSnapshot = emptySnapshot({
    title: "My Live Title",
    description: "Typed while AI was generating",
    tracks: [manualTrack],
  });
  const manualFields = new Set<EditableMetadataField>(["title", "description"]);

  const merged = mergeAiDraftIntoEditorState({
    live: liveSnapshot,
    manualFields,
    mode: "fill",
    nextDraft: {
      title: "AI Overwrite Attempt",
      description: "AI description attempt",
      genre: "Nu-Disco",
      vibe: "Golden hour groove",
      useCase: "Rooftop hangout",
      slug: "ai-overwrite",
      creators: ["DJ AI"],
      djPersona: "Chrome Cassette",
    },
    mappedTracks: [
      makeTrack(1, { origin: "ai" }), // duplicate of live manual track
      makeTrack(2, { origin: "ai" }),
    ],
  });

  assert.equal(merged.nextValues.title, undefined);
  assert.equal(merged.nextValues.description, undefined);
  assert.equal(merged.nextValues.genre, "Nu-Disco");
  assert.equal(merged.nextValues.vibe, "Golden hour groove");
  assert.equal(merged.nextValues.useCase, "Rooftop hangout");
  assert.equal(merged.nextValues.slug, "ai-overwrite");
  assert.equal(merged.nextValues.creators, "DJ AI");
  assert.equal(merged.nextValues.djPersona, "Chrome Cassette");
  assert.equal(merged.nextTracks.length, 2);
  assert.equal(merged.nextTracks[0].origin, "manual");
  assert.equal(merged.nextTracks[0].title, "Track 1 Title");
  assert.equal(merged.nextTracks[1].origin, "ai");
  assert.equal(merged.nextTracks[1].title, "Track 2 Title");
  assert.equal(merged.addedTrackCount, 1);
});

test("buildCompactAiDraftPayload keeps a 100-track playlist under the API size limit", () => {
  const tracks = Array.from({ length: 100 }, (_, i) => makeTrack(i + 1));
  const payload = buildCompactAiDraftPayload({
    snapshot: emptySnapshot({
      title: "Giant Summer Archive",
      description: "A hundred sunny tracks with detailed notes.".repeat(10),
      creators: "DJ Gawain, Friend",
      genre: "House",
      tracks,
    }),
    note: "Fill missing vibe and use case",
    mode: "fill",
  });

  const serializedLength = JSON.stringify(payload).length;
  assert.ok(
    serializedLength <= MAX_AI_REQUEST_CHARS,
    `expected compact payload <= ${MAX_AI_REQUEST_CHARS} chars, got ${serializedLength}`
  );
  assert.ok(serializedLength < 24_000);
  const parsed = playlistConversationSchema.safeParse(payload);
  assert.equal(parsed.success, true);
});

test("buildCompactAiDraftPayload supports untitled playlists with existing tracks and metadata", () => {
  const existingTrack = makeTrack(7, { origin: "manual" });
  const payload = buildCompactAiDraftPayload({
    snapshot: emptySnapshot({
      title: "",
      creators: "DJ Gawain",
      genre: "Neo-Soul",
      sourceUrl: "https://open.spotify.com/playlist/example",
      tracks: [existingTrack],
    }),
    note: "Name this playlist and fill the rest",
    mode: "fill",
  });

  assert.ok(payload.previousDraft);
  assert.equal(payload.previousDraft?.title, undefined);
  assert.deepEqual(payload.previousDraft?.creators, ["DJ Gawain"]);
  assert.equal(payload.previousDraft?.sourceUrl, "https://open.spotify.com/playlist/example");
  assert.equal(payload.previousDraft?.tracks?.length, 1);
  assert.equal(payload.previousDraft?.tracks?.[0].youtubeUrl, existingTrack.youtubeUrl);

  const parsed = playlistConversationSchema.safeParse(payload);
  assert.equal(parsed.success, true);

  const merged = mergePlaylistDraft(
    {
      creators: ["DJ Gawain"],
      genre: "Neo-Soul",
      sourceUrl: "https://open.spotify.com/playlist/example",
      tracks: [{ title: existingTrack.title, artist: existingTrack.artist, musicbrainzId: existingTrack.musicbrainzId, youtubeUrl: existingTrack.youtubeUrl }],
    },
    {
      title: "Velvet Porch Sessions",
      description: "Warm neo-soul for dusk.",
      tracks: [],
    },
    [existingTrack.musicbrainzId]
  );
  assert.equal(merged.title, "Velvet Porch Sessions");
  assert.deepEqual(merged.creators, ["DJ Gawain"]);
  assert.equal(merged.sourceUrl, "https://open.spotify.com/playlist/example");
  assert.equal(merged.tracks?.length, 1);
});

test("regenerate mode refreshes AI fields and tracks while preserving manual selections", () => {
  const manualTrack = makeTrack(1, { origin: "manual" });
  const oldAiTrack = makeTrack(2, { origin: "ai" });
  const liveSnapshot = emptySnapshot({
    title: "Hand-Picked Title",
    description: "Old AI description",
    genre: "Afrobeats",
    vibe: "Old AI vibe",
    useCase: "Old AI use case",
    slug: "hand-picked-title",
    creators: "DJ Gawain",
    djPersona: "Night Bus",
    tracks: [manualTrack, oldAiTrack],
  });
  const manualFields = new Set<EditableMetadataField>(["title", "creators", "djPersona"]);

  const payload = buildCompactAiDraftPayload({
    snapshot: liveSnapshot,
    note: "Try something dreamier",
    mode: "regenerate",
  });
  assert.equal(payload.previousDraft?.tracks?.length, 1);
  assert.equal(payload.previousDraft?.tracks?.[0].title, manualTrack.title);
  assert.match(payload.messages[0].content, /Manual tracks to KEEP/);
  assert.match(payload.messages[0].content, /Previous AI tracks to REPLACE/);

  const merged = mergeAiDraftIntoEditorState({
    live: liveSnapshot,
    manualFields,
    mode: "regenerate",
    nextDraft: {
      title: "AI Replacement Title",
      description: "Fresh dreamy description",
      genre: "Alt-R&B",
      vibe: "Hazy twilight drift",
      useCase: "Late-night unwind",
      slug: "dreamy-drift",
      creators: ["Someone Else"],
      djPersona: "Soft Signal",
    },
    mappedTracks: [
      makeTrack(1, { origin: "ai" }), // collides with kept manual track
      makeTrack(3, { origin: "ai" }),
      makeTrack(4, { origin: "ai" }),
    ],
  });

  // Manual fields preserved
  assert.equal(merged.nextValues.title, undefined);
  assert.equal(merged.nextValues.creators, undefined);
  assert.equal(merged.nextValues.djPersona, undefined);

  // Non-manual fields refreshed
  assert.equal(merged.nextValues.description, "Fresh dreamy description");
  assert.equal(merged.nextValues.genre, "Alt-R&B");
  assert.equal(merged.nextValues.vibe, "Hazy twilight drift");
  assert.equal(merged.nextValues.useCase, "Late-night unwind");
  assert.equal(merged.nextValues.slug, "dreamy-drift");

  // Manual track kept, old AI track replaced, duplicate skipped
  assert.equal(merged.replacedAiTrackCount, 1);
  assert.equal(merged.addedTrackCount, 2);
  assert.deepEqual(
    merged.nextTracks.map((t) => `${t.origin}:${t.title}`),
    ["manual:Track 1 Title", "ai:Track 3 Title", "ai:Track 4 Title"]
  );
});

test("fill mode deduplicates compressed URL-stripped tracks and youtu.be variants", () => {
  const tracks = Array.from({ length: 100 }, (_, i) => makeTrack(i + 1));
  const payload = buildCompactAiDraftPayload({
    snapshot: emptySnapshot({ title: "Giant Archive", tracks }),
    note: "Fill missing vibe",
    mode: "fill",
  });
  const echoedFromServer: EditorFormTrack[] = (payload.previousDraft?.tracks ?? []).map((t) =>
    makeTrack(1, {
      title: t.title,
      artist: t.artist,
      musicbrainzId: t.musicbrainzId ?? "",
      youtubeUrl: "",
      listenUrl: "",
      origin: "ai",
    })
  );
  // Also include a youtu.be variant of Track 1 (different URL string, same video ID).
  echoedFromServer.push(
    makeTrack(1, {
      title: "Track 1 (Official Video)",
      artist: "Different Credit",
      musicbrainzId: "",
      youtubeUrl: "https://youtu.be/vid00000001",
      listenUrl: "https://youtu.be/vid00000001",
      origin: "ai",
    })
  );

  const merged = mergeAiDraftIntoEditorState({
    live: emptySnapshot({ title: "Giant Archive", tracks }),
    manualFields: new Set(["title"]),
    mode: "fill",
    nextDraft: { title: "Giant Archive", vibe: "Sunny archive" },
    mappedTracks: echoedFromServer,
  });

  assert.equal(merged.addedTrackCount, 0);
  assert.equal(merged.nextTracks.length, 100);
  assert.equal(merged.nextValues.vibe, "Sunny archive");
});

test("regenerate mode preserves existing AI tracks when no fresh replacements return", () => {
  const manualTrack = makeTrack(1, { origin: "manual" });
  const existingAiTrack = makeTrack(2, { origin: "ai" });
  const live = emptySnapshot({
    title: "Holiday Mix",
    tracks: [manualTrack, existingAiTrack],
  });

  const emptyResponse = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    mode: "regenerate",
    nextDraft: { title: "Holiday Mix", vibe: "Warmer" },
    mappedTracks: [],
  });
  assert.equal(emptyResponse.replacedAiTrackCount, 0);
  assert.equal(emptyResponse.addedTrackCount, 0);
  assert.deepEqual(
    emptyResponse.nextTracks.map((t) => `${t.origin}:${t.title}`),
    ["manual:Track 1 Title", "ai:Track 2 Title"]
  );

  const duplicateOnlyResponse = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    mode: "regenerate",
    nextDraft: { title: "Holiday Mix", vibe: "Warmer" },
    mappedTracks: [makeTrack(1, { origin: "ai", youtubeUrl: "" })],
  });
  assert.equal(duplicateOnlyResponse.replacedAiTrackCount, 0);
  assert.equal(duplicateOnlyResponse.addedTrackCount, 0);
  assert.deepEqual(
    duplicateOnlyResponse.nextTracks.map((t) => `${t.origin}:${t.title}`),
    ["manual:Track 1 Title", "ai:Track 2 Title"]
  );
});

test("in-flight cleared fields are not repopulated in fill or regenerate mode", () => {
  const live = emptySnapshot({
    title: "My Mix",
    description: "",
    vibe: "",
    genre: "",
  });
  const inFlightEditedFields = new Set<EditableMetadataField>(["description", "vibe"]);

  const fillMerged = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    inFlightEditedFields,
    mode: "fill",
    nextDraft: {
      title: "AI Title",
      description: "AI should not restore cleared description",
      vibe: "AI should not restore cleared vibe",
      genre: "Soul",
    },
    mappedTracks: [],
  });
  assert.equal(fillMerged.nextValues.description, undefined);
  assert.equal(fillMerged.nextValues.vibe, undefined);
  assert.equal(fillMerged.nextValues.genre, "Soul");

  const regenMerged = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    inFlightEditedFields,
    mode: "regenerate",
    nextDraft: {
      title: "AI Title",
      description: "AI should not restore cleared description",
      vibe: "AI should not restore cleared vibe",
      genre: "Funk",
    },
    mappedTracks: [],
  });
  assert.equal(regenMerged.nextValues.description, undefined);
  assert.equal(regenMerged.nextValues.vibe, undefined);
  assert.equal(regenMerged.nextValues.genre, "Funk");
});

test("regenerate mode treats repeated AI suggestions as already seen", () => {
  const manual1 = makeTrack(1, { origin: "manual" });
  const ai2 = makeTrack(2, { origin: "ai" });
  const ai3 = makeTrack(3, { origin: "ai" });
  const ai4 = makeTrack(4, { origin: "ai" });
  const live = emptySnapshot({
    title: "Evening Mix",
    tracks: [manual1, ai2, ai3],
  });

  // Returning only a previous AI track must NOT remove the other existing AI track.
  const repeatedOnly = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    mode: "regenerate",
    nextDraft: { title: "Evening Mix" },
    mappedTracks: [makeTrack(2, { origin: "ai" })],
  });
  assert.equal(repeatedOnly.replacedAiTrackCount, 0);
  assert.equal(repeatedOnly.addedTrackCount, 0);
  assert.deepEqual(
    repeatedOnly.nextTracks.map((t) => `${t.origin}:${t.title}`),
    ["manual:Track 1 Title", "ai:Track 2 Title", "ai:Track 3 Title"]
  );

  // Returning one repeated AI track plus one genuinely new track replaces old AI tracks with only the fresh one.
  const mixed = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    mode: "regenerate",
    nextDraft: { title: "Evening Mix" },
    mappedTracks: [makeTrack(2, { origin: "ai" }), ai4],
  });
  assert.equal(mixed.replacedAiTrackCount, 2);
  assert.equal(mixed.addedTrackCount, 1);
  assert.deepEqual(
    mixed.nextTracks.map((t) => `${t.origin}:${t.title}`),
    ["manual:Track 1 Title", "ai:Track 4 Title"]
  );
});

test("strong recording/video IDs keep alternate recordings with identical artist and title", () => {
  const studio = makeTrack(1, {
    title: "Dreams",
    artist: "Fleetwood Mac",
    musicbrainzId: "mb-studio-1977",
    youtubeUrl: "https://www.youtube.com/watch?v=vidStudio001",
    origin: "manual",
  });
  const liveVersion = makeTrack(2, {
    title: "Dreams",
    artist: "Fleetwood Mac",
    musicbrainzId: "mb-live-1997",
    youtubeUrl: "https://www.youtube.com/watch?v=vidLive00002",
    origin: "ai",
  });
  const compressedDuplicate = makeTrack(3, {
    title: "Dreams",
    artist: "Fleetwood Mac",
    musicbrainzId: "",
    youtubeUrl: "",
    listenUrl: "",
    origin: "ai",
  });

  const live = emptySnapshot({ title: "Classics", tracks: [studio] });
  const merged = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    mode: "fill",
    nextDraft: { title: "Classics" },
    mappedTracks: [liveVersion, compressedDuplicate],
  });

  assert.equal(merged.addedTrackCount, 1);
  assert.equal(merged.nextTracks.length, 2);
  assert.equal(merged.nextTracks[0].musicbrainzId, "mb-studio-1977");
  assert.equal(merged.nextTracks[1].musicbrainzId, "mb-live-1997");
});

test("YouTube video IDs are compared case-sensitively during deduplication", () => {
  const upperId = makeTrack(1, {
    title: "Song One",
    artist: "Artist",
    musicbrainzId: "yt:AbCdEfGhIjK",
    youtubeUrl: "https://www.youtube.com/watch?v=AbCdEfGhIjK",
    origin: "manual",
  });
  const lowerId = makeTrack(2, {
    title: "Song One",
    artist: "Artist",
    musicbrainzId: "yt:abcdefghijk",
    youtubeUrl: "https://www.youtube.com/watch?v=abcdefghijk",
    origin: "ai",
  });
  const exactShortLinkDuplicate = makeTrack(3, {
    title: "Song One",
    artist: "Artist",
    musicbrainzId: "",
    youtubeUrl: "https://youtu.be/AbCdEfGhIjK",
    origin: "ai",
  });

  const live = emptySnapshot({ title: "Case Check", tracks: [upperId] });
  const merged = mergeAiDraftIntoEditorState({
    live,
    manualFields: new Set(["title"]),
    mode: "fill",
    nextDraft: { title: "Case Check" },
    mappedTracks: [lowerId, exactShortLinkDuplicate],
  });

  assert.equal(merged.addedTrackCount, 1);
  assert.equal(merged.nextTracks.length, 2);
  assert.equal(merged.nextTracks[0].musicbrainzId, "yt:AbCdEfGhIjK");
  assert.equal(merged.nextTracks[1].musicbrainzId, "yt:abcdefghijk");
});

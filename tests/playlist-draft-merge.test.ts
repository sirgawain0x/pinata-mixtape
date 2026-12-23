import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAssistantEmbedsToTracks, applyPlaylistTrackChange, mergePlaylistDraft } from "../lib/playlist-draft-merge";
import { previousDraftSchema } from "../lib/playlist-previous-draft";

const track = (id: string, title: string) => ({
  title,
  artist: "Artist",
  musicbrainzId: id,
  listenUrl: `https://www.youtube.com/watch?v=${id}`,
});

test("first draft uses recordingIds as the track list", () => {
  const merged = applyPlaylistTrackChange(null, "replace", ["mb-1", "mb-2"], []);
  assert.deepEqual(merged, ["mb-1", "mb-2"]);
});

test("add-one merges onto a 5-track draft without dropping earlier tracks", () => {
  const previous = {
    title: "Sunset",
    tracks: ["mb-1", "mb-2", "mb-3", "mb-4", "mb-5"].map((id) => track(id, id)),
  };
  const merged = applyPlaylistTrackChange(previous, "add", ["mb-6"], []);
  assert.deepEqual(merged, ["mb-1", "mb-2", "mb-3", "mb-4", "mb-5", "mb-6"]);
  const draft = mergePlaylistDraft(
    previous,
    { title: "Sunset", tracks: [track("mb-6", "Six")] },
    merged
  );
  assert.equal(draft.tracks?.length, 6);
  assert.equal(draft.tracks?.[5].musicbrainzId, "mb-6");
});

test("remove-one drops only the requested recording", () => {
  const previous = {
    title: "Sunset",
    tracks: [track("mb-1", "One"), track("mb-2", "Two"), track("mb-3", "Three")],
  };
  const merged = applyPlaylistTrackChange(previous, "remove", [], ["mb-2"]);
  assert.deepEqual(merged, ["mb-1", "mb-3"]);
});

test("replace preserves omitted tracks and removes only explicit IDs", () => {
  const previous = {
    title: "Sunset",
    tracks: [track("mb-1", "One"), track("mb-2", "Two")],
  };
  const merged = applyPlaylistTrackChange(previous, "replace", ["mb-9", "mb-8"], []);
  assert.deepEqual(merged, ["mb-9", "mb-8", "mb-1", "mb-2"]);
  const reordered = applyPlaylistTrackChange(previous, "replace", ["mb-2", "mb-9"], ["mb-1"]);
  assert.deepEqual(reordered, ["mb-2", "mb-9"]);
  assert.deepEqual(applyPlaylistTrackChange(previous, "replace", [], []), ["mb-1", "mb-2"]);
});

test("mergePlaylistDraft recomputes embed fields and ignores client iframe values", () => {
  const previous = {
    title: "Sunset",
    tracks: [
      {
        ...track("mb-1", "One"),
        embedSourceKind: "iframe_allowed" as const,
        embedIframeUrl: "https://open.spotify.com/embed/evil",
      },
    ],
  };
  const draft = mergePlaylistDraft(previous, { title: "Sunset", tracks: [] }, ["mb-1"]);
  assert.equal(draft.tracks?.[0].embedSourceKind, "youtube");
  assert.equal(draft.tracks?.[0].embedIframeUrl, "");
});

test("applyAssistantEmbedsToTracks keeps YouTube search links as link_only", () => {
  const [out] = applyAssistantEmbedsToTracks([
    { title: "T", artist: "A", listenUrl: "https://www.youtube.com/results?search_query=test" },
  ]);
  assert.equal(out.embedSourceKind, "link_only");
});

test("previousDraft schema rejects unknown fields and oversized track lists", () => {
  assert(previousDraftSchema.safeParse({ title: "Ok", tracks: [] }).success);
  assert(previousDraftSchema.safeParse({ title: "", tracks: [{ title: "One", artist: "A" }] }).success);
  assert(previousDraftSchema.safeParse({ tracks: [{ title: "One", artist: "A" }] }).success);
  assert(!previousDraftSchema.safeParse({ title: "Ok", extra: true }).success);
  assert(
    !previousDraftSchema.safeParse({
      title: "Ok",
      tracks: Array.from({ length: 101 }, (_, index) => ({
        title: `T${index}`,
        artist: "A",
      })),
    }).success
  );
});

test("mergePlaylistDraft fills and preserves vibe, useCase, djPersona, slug, and defaultCreatorName", () => {
  const first = mergePlaylistDraft(
    null,
    {
      title: "Neon Rooftop!",
      description: "Golden hour grooves.",
      genre: "House",
      vibe: "Warm sunset into night",
      useCase: "Rooftop hangout",
      djPersona: "Chrome Cassette",
      tracks: [track("mb-1", "One")],
    },
    ["mb-1"],
    { defaultCreatorName: "DJ Gawain" }
  );
  assert.equal(first.vibe, "Warm sunset into night");
  assert.equal(first.useCase, "Rooftop hangout");
  assert.equal(first.djPersona, "Chrome Cassette");
  assert.equal(first.slug, "neon-rooftop");
  assert.deepEqual(first.creators, ["DJ Gawain"]);

  assert.equal(
    previousDraftSchema.safeParse({
      title: first.title,
      description: first.description,
      creators: first.creators,
      genre: first.genre,
      sourceUrl: first.sourceUrl,
      vibe: first.vibe,
      useCase: first.useCase,
      djPersona: first.djPersona,
      slug: first.slug,
      tracks: first.tracks?.map(({ title, artist, musicbrainzId, listenUrl }) => ({
        title,
        artist,
        musicbrainzId,
        listenUrl,
      })),
    }).success,
    true
  );

  const refined = mergePlaylistDraft(
    first,
    { title: "Neon Rooftop!", tracks: [] },
    ["mb-1"]
  );
  assert.equal(refined.vibe, "Warm sunset into night");
  assert.equal(refined.useCase, "Rooftop hangout");
  assert.equal(refined.djPersona, "Chrome Cassette");
  assert.equal(refined.slug, "neon-rooftop");
  assert.deepEqual(refined.creators, ["DJ Gawain"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMediaSessionMetadata, clampPositionState } from "../lib/media-session";

test("buildMediaSessionMetadata provides fallback app icons and trims fields", () => {
  const meta = buildMediaSessionMetadata({
    title: "  Midnight Drive  ",
    artist: "",
    album: "  Night Tapes ",
    origin: "https://mixtape.creativeplatform.xyz/"
  });

  assert.equal(meta.title, "Midnight Drive");
  assert.equal(meta.artist, "Creative Mixtape");
  assert.equal(meta.album, "Night Tapes");
  assert.deepEqual(meta.artwork, [
    {
      src: "https://mixtape.creativeplatform.xyz/app/icons/icon-192.png",
      sizes: "192x192",
      type: "image/png"
    },
    {
      src: "https://mixtape.creativeplatform.xyz/app/icons/icon-512.png",
      sizes: "512x512",
      type: "image/png"
    }
  ]);
});

test("buildMediaSessionMetadata prepends safe http(s) or relative artwork only", () => {
  const withCustom = buildMediaSessionMetadata({
    title: "Track",
    artworkUrl: "https://cdn.example.com/cover.jpg",
    origin: "https://mixtape.creativeplatform.xyz"
  });
  assert.equal(withCustom.artwork[0]?.src, "https://cdn.example.com/cover.jpg");
  assert.equal(withCustom.artwork.length, 3);

  const withRelative = buildMediaSessionMetadata({
    title: "Track",
    artworkUrl: "/app/og-image.jpg",
    origin: "https://mixtape.creativeplatform.xyz"
  });
  assert.equal(withRelative.artwork[0]?.src, "https://mixtape.creativeplatform.xyz/app/og-image.jpg");

  const withUnsafe = buildMediaSessionMetadata({
    title: "Track",
    artworkUrl: "javascript:alert(1)",
    origin: "https://mixtape.creativeplatform.xyz"
  });
  assert.equal(withUnsafe.artwork.length, 2);
});

test("clampPositionState guards invalid durations/positions and clamps bounds", () => {
  assert.equal(clampPositionState({ duration: 0, position: 10 }), null);
  assert.equal(clampPositionState({ duration: Number.NaN, position: 10 }), null);
  assert.equal(clampPositionState({ duration: 120, position: Number.POSITIVE_INFINITY }), null);

  assert.deepEqual(clampPositionState({ duration: 180, position: -5 }), {
    duration: 180,
    position: 0,
    playbackRate: 1
  });
  assert.deepEqual(clampPositionState({ duration: 180, position: 250, playbackRate: 0 }), {
    duration: 180,
    position: 180,
    playbackRate: 1
  });
  assert.deepEqual(clampPositionState({ duration: 180, position: 42, playbackRate: 1.25 }), {
    duration: 180,
    position: 42,
    playbackRate: 1.25
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getSegmentYoutubeVideoId,
  isStationSegmentPlayable,
  nextStationIndex,
  prevStationIndex,
  shouldContinueAfterError,
  type StationSegment,
} from "../lib/station-playback";

function makeMusicSegment(id: number, youtubeUrl: string): StationSegment {
  return {
    id,
    position: id,
    kind: "music",
    title: `Track ${id}`,
    body: "",
    audioCid: "",
    audioUrl: "",
    durationSeconds: null,
    song: {
      title: `Track ${id}`,
      artist: "Artist",
      youtubeUrl,
      embedSourceKind: "youtube",
      embedIframeUrl: "",
    },
  };
}

test("nextStationIndex loops continuously for 24/7 radio", () => {
  assert.equal(nextStationIndex(0, 7), 1);
  assert.equal(nextStationIndex(5, 7), 6);
  assert.equal(nextStationIndex(6, 7), 0);
  assert.equal(nextStationIndex(0, 1), 0);
  assert.equal(nextStationIndex(0, 0), 0);
});

test("prevStationIndex wraps backward continuously for 24/7 radio", () => {
  assert.equal(prevStationIndex(0, 7), 6);
  assert.equal(prevStationIndex(1, 7), 0);
  assert.equal(prevStationIndex(6, 7), 5);
  assert.equal(prevStationIndex(0, 1), 0);
  assert.equal(prevStationIndex(0, 0), 0);
});

test("shouldContinueAfterError stops infinite loop once entire queue fails", () => {
  assert.equal(shouldContinueAfterError(1, 7), true);
  assert.equal(shouldContinueAfterError(6, 7), true);
  assert.equal(shouldContinueAfterError(7, 7), false);
  assert.equal(shouldContinueAfterError(1, 1), false);
  assert.equal(shouldContinueAfterError(0, 0), false);
});

test("getSegmentYoutubeVideoId parses watch, list=RD, and youtu.be URLs from radio-test", () => {
  const rdTrack = makeMusicSegment(
    6,
    "https://www.youtube.com/watch?v=SD4yRDY9mek&list=RDSD4yRDY9mek"
  );
  const shortTrack = makeMusicSegment(14, "https://youtu.be/LO2RPDZkY88?si=BD43-nlUu20qiNP8");
  const badTrack = makeMusicSegment(99, "https://www.youtube.com/results?search_query=test");

  assert.equal(getSegmentYoutubeVideoId(rdTrack), "SD4yRDY9mek");
  assert.equal(getSegmentYoutubeVideoId(shortTrack), "LO2RPDZkY88");
  assert.equal(getSegmentYoutubeVideoId(badTrack), "");
  assert.equal(isStationSegmentPlayable(rdTrack), true);
  assert.equal(isStationSegmentPlayable(shortTrack), true);
  assert.equal(isStationSegmentPlayable(badTrack), false);
});

test("isStationSegmentPlayable handles text, voice, and upload segments", () => {
  const textOnly: StationSegment = {
    id: 1,
    position: 1,
    kind: "text",
    title: "Station ID",
    body: "Live on Creative Mixtape Radio",
    audioCid: "",
    audioUrl: "",
    durationSeconds: 12,
    song: null,
  };
  const emptyVoice: StationSegment = {
    id: 2,
    position: 2,
    kind: "voice",
    title: "Missing clip",
    body: "",
    audioCid: "",
    audioUrl: "",
    durationSeconds: null,
    song: null,
  };
  const playableVoice: StationSegment = {
    ...emptyVoice,
    id: 3,
    audioUrl: "https://api.grove.storage/clip.mp3",
  };

  assert.equal(isStationSegmentPlayable(textOnly), true);
  assert.equal(isStationSegmentPlayable(emptyVoice), false);
  assert.equal(isStationSegmentPlayable(playableVoice), true);
});

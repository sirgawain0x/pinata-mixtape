import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyPartyRemoteCommands,
  isAbortPlaybackError,
  resolvePlaybackToggleIntent,
  transitionSyncPlaybackState,
  type MixPlaybackCommandTarget,
  type SyncPlaybackState
} from "../lib/mix-playback-state";

function createHarness(initial: Partial<SyncPlaybackState> = {}, options?: {
  canPlayActive?: boolean;
  deferredAutoplay?: boolean;
}) {
  let state: SyncPlaybackState = {
    isPlaying: initial.isPlaying ?? false,
    pendingAutoplay: initial.pendingAutoplay ?? false
  };
  let trackIndex = 0;
  let lastSeek: number | null = null;
  const calls: string[] = [];

  const target: MixPlaybackCommandTarget = {
    play: () => {
      const next = transitionSyncPlaybackState(state, "play", options);
      state = next.next;
      calls.push(next.effect === "none" ? "play(noop)" : "play");
    },
    pause: () => {
      const next = transitionSyncPlaybackState(state, "pause", options);
      state = next.next;
      calls.push("pause");
    },
    togglePlay: () => {
      const intent = resolvePlaybackToggleIntent(state);
      if (intent === "pause") {
        target.pause();
      } else {
        target.play();
      }
    },
    skip: () => {
      trackIndex += 1;
      state = transitionSyncPlaybackState(state, "queue_autoplay").next;
      calls.push(`next:${trackIndex}`);
    },
    previous: () => {
      trackIndex = Math.max(0, trackIndex - 1);
      state = transitionSyncPlaybackState(state, "queue_autoplay").next;
      calls.push(`previous:${trackIndex}`);
    },
    playTrack: (idx) => {
      trackIndex = idx;
      target.pause();
      state = transitionSyncPlaybackState(state, "queue_autoplay").next;
      calls.push(`select_track:${idx}`);
    },
    seek: (seconds) => {
      lastSeek = seconds;
      calls.push(`seek:${seconds}`);
    }
  };

  return {
    target,
    getState: () => state,
    getTrackIndex: () => trackIndex,
    getLastSeek: () => lastSeek,
    calls
  };
}

test("rapid batched toggle commands read synchronous playback state instead of stale render state", () => {
  // Starting paused: two rapid toggles => play, then pause (ends paused).
  const pausedDouble = createHarness({ isPlaying: false });
  const seq1 = applyPartyRemoteCommands(
    [
      { seq: 1, command: "toggle" },
      { seq: 2, command: "toggle" }
    ],
    0,
    pausedDouble.target
  );
  assert.equal(seq1, 2);
  assert.deepEqual(pausedDouble.calls, ["play", "pause"]);
  assert.deepEqual(pausedDouble.getState(), { isPlaying: false, pendingAutoplay: false });

  // Starting playing: two rapid toggles => pause, then play (ends playing).
  const playingDouble = createHarness({ isPlaying: true });
  applyPartyRemoteCommands(
    [
      { seq: 1, command: "toggle" },
      { seq: 2, command: "toggle" }
    ],
    0,
    playingDouble.target
  );
  assert.deepEqual(playingDouble.calls, ["pause", "play"]);
  assert.deepEqual(playingDouble.getState(), { isPlaying: true, pendingAutoplay: false });

  // Starting paused: three rapid toggles => play, pause, play (ends playing).
  const pausedTriple = createHarness({ isPlaying: false });
  applyPartyRemoteCommands(
    [
      { seq: 1, command: "toggle" },
      { seq: 2, command: "toggle" },
      { seq: 3, command: "toggle" }
    ],
    0,
    pausedTriple.target
  );
  assert.deepEqual(pausedTriple.calls, ["play", "pause", "play"]);
  assert.deepEqual(pausedTriple.getState(), { isPlaying: true, pendingAutoplay: false });

  // play followed by toggle => ends paused.
  const playThenToggle = createHarness({ isPlaying: false });
  applyPartyRemoteCommands(
    [
      { seq: 1, command: "play" },
      { seq: 2, command: "toggle" }
    ],
    0,
    playThenToggle.target
  );
  assert.deepEqual(playThenToggle.calls, ["play", "pause"]);
  assert.deepEqual(playThenToggle.getState(), { isPlaying: false, pendingAutoplay: false });

  // pause followed by toggle => ends playing.
  const pauseThenToggle = createHarness({ isPlaying: true });
  applyPartyRemoteCommands(
    [
      { seq: 1, command: "pause" },
      { seq: 2, command: "toggle" }
    ],
    0,
    pauseThenToggle.target
  );
  assert.deepEqual(pauseThenToggle.calls, ["pause", "play"]);
  assert.deepEqual(pauseThenToggle.getState(), { isPlaying: true, pendingAutoplay: false });
});

test("track switch followed by toggle pauses the pending autoplay instead of double-playing", () => {
  const nextThenToggle = createHarness({ isPlaying: false });
  applyPartyRemoteCommands(
    [
      { seq: 1, command: "next" },
      { seq: 2, command: "toggle" }
    ],
    0,
    nextThenToggle.target
  );
  assert.equal(nextThenToggle.getTrackIndex(), 1);
  assert.deepEqual(nextThenToggle.calls, ["next:1", "pause"]);
  assert.deepEqual(nextThenToggle.getState(), { isPlaying: false, pendingAutoplay: false });

  const selectThenToggle = createHarness({ isPlaying: true });
  applyPartyRemoteCommands(
    [
      { seq: 1, command: "select_track", payload: { trackIndex: 2 } },
      { seq: 2, command: "toggle" }
    ],
    0,
    selectThenToggle.target
  );
  assert.equal(selectThenToggle.getTrackIndex(), 2);
  assert.deepEqual(selectThenToggle.calls, ["pause", "select_track:2", "pause"]);
  assert.deepEqual(selectThenToggle.getState(), { isPlaying: false, pendingAutoplay: false });
});

test("deferred YouTube autoplay toggles pendingAutoplay cleanly and non-playable source stays paused", () => {
  const deferred = createHarness({ isPlaying: false }, { deferredAutoplay: true });
  applyPartyRemoteCommands(
    [
      { seq: 1, command: "toggle" },
      { seq: 2, command: "toggle" }
    ],
    0,
    deferred.target
  );
  assert.deepEqual(deferred.calls, ["play", "pause"]);
  assert.deepEqual(deferred.getState(), { isPlaying: false, pendingAutoplay: false });

  // Single toggle while deferred sets pendingAutoplay: true without falsely claiming isPlaying: true.
  const deferredSingle = createHarness({ isPlaying: false }, { deferredAutoplay: true });
  applyPartyRemoteCommands([{ seq: 1, command: "toggle" }], 0, deferredSingle.target);
  assert.deepEqual(deferredSingle.getState(), { isPlaying: false, pendingAutoplay: true });

  // Non-playable active source (e.g. iframe) stays unchanged.
  const nonPlayable = createHarness({ isPlaying: false }, { canPlayActive: false });
  applyPartyRemoteCommands([{ seq: 1, command: "toggle" }], 0, nonPlayable.target);
  assert.deepEqual(nonPlayable.calls, ["play(noop)"]);
  assert.deepEqual(nonPlayable.getState(), { isPlaying: false, pendingAutoplay: false });
});

test("isAbortPlaybackError distinguishes AbortError from genuine playback failures", () => {
  assert.equal(isAbortPlaybackError({ name: "AbortError" }), true);
  assert.equal(isAbortPlaybackError(new DOMException("aborted", "AbortError")), true);
  assert.equal(isAbortPlaybackError(new DOMException("blocked", "NotAllowedError")), false);
  assert.equal(isAbortPlaybackError(new Error("boom")), false);
  assert.equal(isAbortPlaybackError(null), false);
  assert.equal(isAbortPlaybackError("AbortError"), false);
});

test("applyPartyRemoteCommands skips stale seq entries and rejects invalid payloads", () => {
  const harness = createHarness({ isPlaying: false });
  const nextSeq = applyPartyRemoteCommands(
    [
      { seq: 2, command: "play" },
      { seq: 3, command: "select_track", payload: { trackIndex: -1 } },
      { seq: 4, command: "select_track", payload: { trackIndex: 1.5 } },
      { seq: 5, command: "seek", payload: { positionSeconds: -4 } },
      { seq: 6, command: "seek", payload: { positionSeconds: Number.NaN } },
      { seq: 7, command: "seek", payload: { positionSeconds: 42 } },
      { seq: 8, command: "unknown_cmd" }
    ],
    2,
    harness.target
  );
  assert.equal(nextSeq, 8);
  assert.equal(harness.getLastSeek(), 42);
  assert.deepEqual(harness.calls, ["seek:42"]);
});

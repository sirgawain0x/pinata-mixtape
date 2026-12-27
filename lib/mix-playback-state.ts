export type SyncPlaybackState = {
  isPlaying: boolean;
  pendingAutoplay: boolean;
};

export type SyncPlaybackAction =
  | "play"
  | "pause"
  | "toggle"
  | "queue_autoplay"
  | "queue_ended"
  | "reset";

export type SyncPlaybackTransition = {
  next: SyncPlaybackState;
  effect: "play" | "pause" | "none";
};

export type PartyQueuedCommand = {
  seq: number;
  command: string;
  payload?: Record<string, unknown>;
};

export type MixPlaybackCommandTarget = {
  play: () => void;
  pause: () => void;
  togglePlay: () => void;
  skip: () => void;
  previous: () => void;
  playTrack: (trackIndex: number) => void;
  seek: (seconds: number) => void;
};

export function resolvePlaybackToggleIntent(state: SyncPlaybackState): "play" | "pause" {
  return state.isPlaying || state.pendingAutoplay ? "pause" : "play";
}

export function transitionSyncPlaybackState(
  state: SyncPlaybackState,
  action: SyncPlaybackAction,
  options?: { canPlayActive?: boolean; deferredAutoplay?: boolean }
): SyncPlaybackTransition {
  switch (action) {
    case "play": {
      if (options?.canPlayActive === false) {
        return { next: state, effect: "none" };
      }
      if (options?.deferredAutoplay) {
        return {
          next: { isPlaying: false, pendingAutoplay: true },
          effect: "play"
        };
      }
      return {
        next: { isPlaying: true, pendingAutoplay: false },
        effect: "play"
      };
    }
    case "pause": {
      return {
        next: { isPlaying: false, pendingAutoplay: false },
        effect: "pause"
      };
    }
    case "toggle": {
      const intent = resolvePlaybackToggleIntent(state);
      return transitionSyncPlaybackState(state, intent, options);
    }
    case "queue_autoplay": {
      return {
        next: { isPlaying: false, pendingAutoplay: true },
        effect: "none"
      };
    }
    case "queue_ended":
    case "reset": {
      return {
        next: { isPlaying: false, pendingAutoplay: false },
        effect: "none"
      };
    }
  }
}

export function isAbortPlaybackError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return "name" in error && (error as { name?: unknown }).name === "AbortError";
}

export function applyPartyRemoteCommands(
  commands: PartyQueuedCommand[] | undefined,
  lastAppliedSeq: number,
  target: MixPlaybackCommandTarget
): number {
  let nextSeq = lastAppliedSeq;
  for (const entry of commands ?? []) {
    if (entry.seq <= nextSeq) continue;
    nextSeq = entry.seq;
    const payload = entry.payload ?? {};
    switch (entry.command) {
      case "play":
        target.play();
        break;
      case "pause":
        target.pause();
        break;
      case "toggle":
        target.togglePlay();
        break;
      case "next":
        target.skip();
        break;
      case "previous":
        target.previous();
        break;
      case "select_track": {
        const trackIndex = Number(payload.trackIndex);
        if (Number.isInteger(trackIndex) && trackIndex >= 0) {
          target.playTrack(trackIndex);
        }
        break;
      }
      case "seek": {
        const positionSeconds = Number(payload.positionSeconds);
        if (Number.isFinite(positionSeconds) && positionSeconds >= 0) {
          target.seek(positionSeconds);
        }
        break;
      }
      default:
        break;
    }
  }
  return nextSeq;
}

"use client";

import { useEffect, useRef } from "react";
import { buildMediaSessionMetadata, clampPositionState } from "../../lib/media-session";

export type UseMediaSessionOptions = {
  enabled: boolean;
  title: string;
  artist?: string;
  album?: string;
  artworkUrl?: string;
  isPlaying: boolean;
  position?: number;
  duration?: number;
  onPlay?: () => void;
  onPause?: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  onSeek?: (seconds: number) => void;
};

const ACTION_LIST: MediaSessionAction[] = [
  "play",
  "pause",
  "stop",
  "previoustrack",
  "nexttrack",
  "seekto"
];

function safeSetActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
  try {
    navigator.mediaSession.setActionHandler(action, handler);
  } catch {
    // Unsupported action in this browser/runtime.
  }
}

export function useMediaSession({
  enabled,
  title,
  artist,
  album,
  artworkUrl,
  isPlaying,
  position,
  duration,
  onPlay,
  onPause,
  onPrevious,
  onNext,
  onSeek
}: UseMediaSessionOptions) {
  const callbacksRef = useRef({ onPlay, onPause, onPrevious, onNext, onSeek });
  callbacksRef.current = { onPlay, onPause, onPrevious, onNext, onSeek };

  const hasPlay = Boolean(onPlay);
  const hasPause = Boolean(onPause);
  const hasPrevious = Boolean(onPrevious);
  const hasNext = Boolean(onNext);
  const hasSeek = Boolean(onSeek);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    if (!enabled) {
      navigator.mediaSession.playbackState = "none";
      for (const action of ACTION_LIST) {
        safeSetActionHandler(action, null);
      }
      return;
    }

    if (typeof MediaMetadata !== "undefined") {
      try {
        const origin = typeof window !== "undefined" ? window.location.origin : "";
        const metadata = buildMediaSessionMetadata({ title, artist, album, artworkUrl, origin });
        navigator.mediaSession.metadata = new MediaMetadata(metadata);
      } catch {
        // Ignore browsers that reject MediaMetadata construction.
      }
    }
  }, [enabled, title, artist, album, artworkUrl]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = !enabled ? "none" : isPlaying ? "playing" : "paused";
  }, [enabled, isPlaying]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    if (!enabled) return;

    safeSetActionHandler("play", hasPlay ? () => callbacksRef.current.onPlay?.() : null);
    safeSetActionHandler("pause", hasPause ? () => callbacksRef.current.onPause?.() : null);
    safeSetActionHandler("stop", hasPause ? () => callbacksRef.current.onPause?.() : null);
    safeSetActionHandler(
      "previoustrack",
      hasPrevious ? () => callbacksRef.current.onPrevious?.() : null
    );
    safeSetActionHandler("nexttrack", hasNext ? () => callbacksRef.current.onNext?.() : null);
    safeSetActionHandler(
      "seekto",
      hasSeek
        ? (details) => {
            if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) {
              callbacksRef.current.onSeek?.(details.seekTime);
            }
          }
        : null
    );

    return () => {
      for (const action of ACTION_LIST) {
        safeSetActionHandler(action, null);
      }
      navigator.mediaSession.playbackState = "none";
    };
  }, [enabled, hasPlay, hasPause, hasPrevious, hasNext, hasSeek]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    if (!enabled || typeof navigator.mediaSession.setPositionState !== "function") return;
    const state = clampPositionState({
      duration: duration ?? 0,
      position: position ?? 0,
      playbackRate: 1
    });
    if (!state) return;
    try {
      navigator.mediaSession.setPositionState(state);
    } catch {
      // Ignore browsers that reject position state updates.
    }
  }, [enabled, duration, position]);
}

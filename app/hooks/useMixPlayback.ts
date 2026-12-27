"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mountYoutubePlayer } from "../../lib/youtube-iframe-api";
import {
  isAbortPlaybackError,
  resolvePlaybackToggleIntent,
  transitionSyncPlaybackState,
  type SyncPlaybackState
} from "../../lib/mix-playback-state";
import {
  resolvePlaybackSource,
  type PlaybackSourceKind,
  type ResolvedPlaybackSource,
  type SongPlaybackFields
} from "../../lib/song-playback";
import { isTrackHiddenFromPublicPlayback } from "../../lib/track-playback-policy";
import { youtubeVideoId } from "../../lib/youtube";
import { useMediaSession } from "./useMediaSession";

export type MixYtPlayer = {
  destroy: () => void;
  getPlaylistIndex: () => number;
  getPlayerState: () => number;
  getVolume: () => number;
  setVolume: (volume: number) => void;
  getVideoData: () => { video_id?: string };
  playVideo?: () => void;
  pauseVideo?: () => void;
  loadVideoById?: (videoId: string) => void;
  cueVideoById?: (videoId: string) => void;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  getCurrentTime?: () => number;
  getDuration?: () => number;
};

export type MixTrackFields = SongPlaybackFields & {
  title: string;
  artist: string;
  youtubeUrl?: string;
};

export type MixQueueItem = {
  trackIndex: number;
  track: MixTrackFields;
  source: ResolvedPlaybackSource;
  playable: boolean;
};

export type MixPlaybackError = {
  title: string;
  artist: string;
  url?: string;
  videoId?: string;
  message: string;
};

type Options = {
  tracks: MixTrackFields[];
  mixId: number | null;
  mixTitle?: string;
  ytElementId: string | null;
  initialTrackIndex?: number;
  fallbackToFirstPlayable?: boolean;
  enabled?: boolean;
  mediaSessionEnabled?: boolean;
  onTrackPlaying?: (trackIndex: number) => void;
  onLastTrackEnded?: () => void;
};

function isPlayableSource(source: ResolvedPlaybackSource, track: MixTrackFields): boolean {
  if (isTrackHiddenFromPublicPlayback(track)) return false;
  return source.kind !== "link_only";
}

function pinataUrlForItem(item: MixQueueItem | null | undefined): string {
  if (!item || item.source.kind !== "pinata") return "";
  return item.source.audioUrl ?? item.track.audioUrl?.trim() ?? "";
}

export function useMixPlayback({
  tracks,
  mixId,
  mixTitle,
  ytElementId,
  initialTrackIndex = 0,
  fallbackToFirstPlayable = true,
  enabled = true,
  mediaSessionEnabled = true,
  onTrackPlaying,
  onLastTrackEnded
}: Options) {
  const queue = useMemo<MixQueueItem[]>(() => {
    return tracks.map((track, trackIndex) => {
      const source = resolvePlaybackSource(track);
      return {
        trackIndex,
        track,
        source,
        playable: isPlayableSource(source, track)
      };
    });
  }, [tracks]);

  const playableQueue = useMemo(() => queue.filter((item) => item.playable), [queue]);
  const firstYoutubeItem = useMemo(
    () =>
      playableQueue.find(
        (item) => item.source.kind === "youtube" && Boolean(item.source.youtubeVideoId)
      ) ?? null,
    [playableQueue]
  );
  const firstYoutubeVideoId = firstYoutubeItem?.source.youtubeVideoId ?? "";
  const hasYoutubeTrack = Boolean(firstYoutubeVideoId);

  const [queuePosition, setQueuePosition] = useState(() => {
    const position = playableQueue.findIndex((item) => item.trackIndex === initialTrackIndex);
    return position < 0 && fallbackToFirstPlayable ? 0 : position;
  });
  const [isPlaying, setIsPlayingState] = useState(false);
  const [playerReady, setPlayerReady] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState<MixPlaybackError | null>(null);
  const [audioElement, setAudioElement] = useState<HTMLAudioElement | null>(null);

  const syncPlaybackRef = useRef<SyncPlaybackState>({
    isPlaying: false,
    pendingAutoplay: false
  });
  const setIsPlaying = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(syncPlaybackRef.current.isPlaying) : next;
    syncPlaybackRef.current = {
      isPlaying: resolved,
      pendingAutoplay: resolved ? false : syncPlaybackRef.current.pendingAutoplay
    };
    setIsPlayingState(resolved);
  }, []);
  const ytPlayerRef = useRef<MixYtPlayer | null>(null);
  const loadedVideoIdRef = useRef<string>("");
  const pendingYoutubeRef = useRef<{ videoId: string; autoplay: boolean } | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioSourceKeyRef = useRef<string>("");
  const mixIdRef = useRef(mixId);
  const lastSeekRef = useRef<{ mixId: number | null; trackIndex: number }>({
    mixId: null,
    trackIndex: -1
  });
  const onTrackPlayingRef = useRef(onTrackPlaying);
  const onLastTrackEndedRef = useRef(onLastTrackEnded);
  onTrackPlayingRef.current = onTrackPlaying;
  onLastTrackEndedRef.current = onLastTrackEnded;

  const currentItem = playableQueue[queuePosition] ?? null;
  const currentTrackIndex = currentItem?.trackIndex ?? initialTrackIndex;
  const currentSource = currentItem?.source ?? null;
  const currentSourceKind: PlaybackSourceKind | null = currentSource?.kind ?? null;

  const playableQueueRef = useRef(playableQueue);
  const queuePositionRef = useRef(queuePosition);
  const currentItemRef = useRef(currentItem);
  playableQueueRef.current = playableQueue;
  queuePositionRef.current = queuePosition;
  currentItemRef.current = currentItem;

  const resetPlayback = useCallback(() => {
    syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "reset").next;
    pendingYoutubeRef.current = null;
    setQueuePosition(0);
    setIsPlayingState(false);
    setPlayerReady(false);
    setCurrentTime(0);
    setDuration(0);
    setError(null);
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
      audioRef.current.load();
    }
    audioSourceKeyRef.current = "";
    lastSeekRef.current = { mixId: null, trackIndex: -1 };
  }, []);

  useEffect(() => {
    if (mixIdRef.current !== mixId) {
      mixIdRef.current = mixId;
      resetPlayback();
    }
  }, [mixId, resetPlayback]);

  useEffect(() => {
    if (!enabled) return;
    const mixChanged = lastSeekRef.current.mixId !== mixId;
    const trackTargetChanged = lastSeekRef.current.trackIndex !== initialTrackIndex;
    if (!mixChanged && !trackTargetChanged) return;

    lastSeekRef.current = { mixId, trackIndex: initialTrackIndex };
    const playableIndex = playableQueue.findIndex((item) => item.trackIndex === initialTrackIndex);
    if (playableIndex >= 0 || !fallbackToFirstPlayable) setQueuePosition(playableIndex);
  }, [enabled, fallbackToFirstPlayable, initialTrackIndex, mixId, playableQueue]);

  const notifyTrackPlaying = useCallback((trackIndex: number) => {
    onTrackPlayingRef.current?.(trackIndex);
  }, []);

  const advanceQueue = useCallback(
    (options?: { keepAudioRunning?: boolean }) => {
      const pos = queuePositionRef.current;
      const list = playableQueueRef.current;
      if (pos >= list.length - 1) {
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "queue_ended"
        ).next;
        setIsPlayingState(false);
        return;
      }
      const nextPos = pos + 1;
      const nextItem = list[nextPos] ?? null;
      queuePositionRef.current = nextPos;
      currentItemRef.current = nextItem;
      setError(null);
      setCurrentTime(0);
      setDuration(0);

      if (!options?.keepAudioRunning) {
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "queue_autoplay"
        ).next;
        setIsPlayingState(false);
        setPlayerReady(nextItem?.source.kind === "iframe" || nextItem?.source.kind === "livepeer");
        if (audioRef.current && nextItem?.source.kind !== "pinata") {
          audioRef.current.pause();
        }
      } else {
        setPlayerReady(true);
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "play"
        ).next;
      }
      setQueuePosition(nextPos);
    },
    []
  );

  const skip = useCallback(() => {
    advanceQueue();
  }, [advanceQueue]);

  const previous = useCallback(() => {
    const pos = queuePositionRef.current;
    if (pos <= 0) {
      // Restart current track if past 3 seconds.
      const item = currentItemRef.current;
      if (item?.source.kind === "pinata" && audioRef.current) {
        audioRef.current.currentTime = 0;
        setCurrentTime(0);
        return;
      }
      if (item?.source.kind === "youtube" && ytPlayerRef.current?.seekTo) {
        ytPlayerRef.current.seekTo(0, true);
        setCurrentTime(0);
        return;
      }
      return;
    }
    const prevPos = pos - 1;
    const prevItem = playableQueueRef.current[prevPos] ?? null;
    queuePositionRef.current = prevPos;
    currentItemRef.current = prevItem;
    setError(null);
    syncPlaybackRef.current = transitionSyncPlaybackState(
      syncPlaybackRef.current,
      "queue_autoplay"
    ).next;
    setIsPlayingState(false);
    setCurrentTime(0);
    setDuration(0);
    if (audioRef.current && prevItem?.source.kind !== "pinata") {
      audioRef.current.pause();
    }
    setPlayerReady(prevItem?.source.kind === "iframe" || prevItem?.source.kind === "livepeer");
    setQueuePosition(prevPos);
  }, []);

  // Create one persistent DOM-attached <audio> element so mobile Safari/PWA keeps the
  // background audio session alive across track transitions when the screen is locked.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const audio = document.createElement("audio");
    audio.preload = "auto";
    audio.setAttribute("playsinline", "");
    audio.setAttribute("x-webkit-airplay", "allow");
    if ("disableRemotePlayback" in audio) {
      audio.disableRemotePlayback = false;
    }
    audio.style.position = "fixed";
    audio.style.width = "0";
    audio.style.height = "0";
    audio.style.opacity = "0";
    audio.style.pointerEvents = "none";
    audio.setAttribute("aria-hidden", "true");
    document.body.appendChild(audio);
    audioRef.current = audio;
    setAudioElement(audio);

    const onPlay = () => {
      const active = currentItemRef.current;
      if (!active || active.source.kind !== "pinata" || audio.paused) return;
      setIsPlaying(true);
      setError(null);
      notifyTrackPlaying(active.trackIndex);
    };
    const onPause = () => {
      const active = currentItemRef.current;
      if (!active || active.source.kind !== "pinata") return;
      setIsPlaying(false);
    };
    const onTimeUpdate = () => {
      const active = currentItemRef.current;
      if (!active || active.source.kind !== "pinata") return;
      setCurrentTime(audio.currentTime || 0);
      setDuration(Number.isFinite(audio.duration) ? audio.duration : 0);
    };
    const onLoadedMetadata = () => {
      const active = currentItemRef.current;
      if (!active || active.source.kind !== "pinata") return;
      setDuration(Number.isFinite(audio.duration) ? audio.duration : 0);
    };
    const onEnded = () => {
      const pos = queuePositionRef.current;
      const list = playableQueueRef.current;
      if (pos >= list.length - 1) {
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "queue_ended"
        ).next;
        setIsPlayingState(false);
        setCurrentTime(0);
        onLastTrackEndedRef.current?.();
        return;
      }

      const nextItem = list[pos + 1];
      const nextUrl = pinataUrlForItem(nextItem);
      if (nextItem && nextItem.source.kind === "pinata" && nextUrl) {
        // Synchronously hand off src/play inside the ended event to preserve iOS lock-screen audio.
        const nextKey = `${nextItem.trackIndex}:${nextUrl}`;
        audioSourceKeyRef.current = nextKey;
        audio.src = nextUrl;
        audio.load();
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "play"
        ).next;
        void audio.play().catch((err) => {
          if (!syncPlaybackRef.current.isPlaying || isAbortPlaybackError(err)) return;
          syncPlaybackRef.current = transitionSyncPlaybackState(
            syncPlaybackRef.current,
            "reset"
          ).next;
          setIsPlayingState(false);
          setError({
            title: nextItem.track.title,
            artist: nextItem.track.artist,
            message: "Playback was blocked by the browser."
          });
        });
        advanceQueue({ keepAudioRunning: true });
        return;
      }

      syncPlaybackRef.current = transitionSyncPlaybackState(
        syncPlaybackRef.current,
        "queue_autoplay"
      ).next;
      setIsPlayingState(false);
      advanceQueue();
    };
    const onError = () => {
      const active = currentItemRef.current;
      if (!active || active.source.kind !== "pinata") return;
      if (!audio.getAttribute("src")) return;
      setError({
        title: active.track.title,
        artist: active.track.artist,
        message: "Could not play hosted audio for this track."
      });
      syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "reset").next;
      setIsPlayingState(false);
    };

    audio.addEventListener("play", onPlay);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("loadedmetadata", onLoadedMetadata);
    audio.addEventListener("durationchange", onLoadedMetadata);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("error", onError);

    return () => {
      audio.pause();
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("loadedmetadata", onLoadedMetadata);
      audio.removeEventListener("durationchange", onLoadedMetadata);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("error", onError);
      audio.removeAttribute("src");
      audio.remove();
      audioRef.current = null;
      audioSourceKeyRef.current = "";
      setAudioElement(null);
    };
  }, [advanceQueue, notifyTrackPlaying, setIsPlaying]);

  // Mount ONE persistent YT.Player per (mixId, ytElementId) so browser autoplay permission
  // stays granted across back-to-back tracks and remote commands.
  useEffect(() => {
    if (!enabled || !ytElementId || !hasYoutubeTrack || !firstYoutubeVideoId) {
      return;
    }

    const shell = document.getElementById(ytElementId);
    if (!shell) return;

    let cancelled = false;
    loadedVideoIdRef.current = firstYoutubeVideoId;

    const reportError = (message: string) => {
      if (cancelled) return;
      const active = currentItemRef.current;
      syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "reset").next;
      setError({
        title: active?.track.title ?? "",
        artist: active?.track.artist ?? "",
        url: active?.source.outboundUrl,
        videoId: active?.source.youtubeVideoId,
        message
      });
      setIsPlayingState(false);
    };

    const unmount = mountYoutubePlayer(
      shell,
      firstYoutubeVideoId,
      firstYoutubeItem?.track.title ?? mixTitle ?? "YouTube player",
      {
        onReady: ({ target }) => {
          if (cancelled) return;
          const player = target as MixYtPlayer;
          ytPlayerRef.current = player;

          const pending = pendingYoutubeRef.current;
          pendingYoutubeRef.current = null;
          if (pending) {
            if (loadedVideoIdRef.current !== pending.videoId) {
              loadedVideoIdRef.current = pending.videoId;
              if (pending.autoplay) {
                syncPlaybackRef.current = transitionSyncPlaybackState(
                  syncPlaybackRef.current,
                  "play"
                ).next;
                player.loadVideoById?.(pending.videoId);
              } else {
                player.cueVideoById?.(pending.videoId);
              }
            } else if (pending.autoplay) {
              syncPlaybackRef.current = transitionSyncPlaybackState(
                syncPlaybackRef.current,
                "play"
              ).next;
              player.playVideo?.();
            }
          } else if (currentItemRef.current?.source.kind === "youtube") {
            const activeVideoId = currentItemRef.current.source.youtubeVideoId ?? "";
            const shouldAutoplay = syncPlaybackRef.current.pendingAutoplay;
            if (activeVideoId && loadedVideoIdRef.current !== activeVideoId) {
              loadedVideoIdRef.current = activeVideoId;
              if (shouldAutoplay) {
                syncPlaybackRef.current = transitionSyncPlaybackState(
                  syncPlaybackRef.current,
                  "play"
                ).next;
                player.loadVideoById?.(activeVideoId);
              } else {
                player.cueVideoById?.(activeVideoId);
              }
            } else if (shouldAutoplay) {
              syncPlaybackRef.current = transitionSyncPlaybackState(
                syncPlaybackRef.current,
                "play"
              ).next;
              player.playVideo?.();
            }
          }

          if (currentItemRef.current?.source.kind === "youtube") {
            setPlayerReady(true);
            setError(null);
          }
        },
        onError: () => reportError("This YouTube video is unavailable or cannot be embedded."),
        onAutoplayBlocked: () =>
          reportError("Your browser blocked playback. Press Play in the video player."),
        onStateChange: ({ data }) => {
          const state = window.YT?.PlayerState;
          if (cancelled || !state) return;
          const active = currentItemRef.current;
          if (!active || active.source.kind !== "youtube") return;
          if (data === state.PLAYING) {
            setIsPlaying(true);
            setError(null);
            notifyTrackPlaying(active.trackIndex);
          } else if (data === state.ENDED) {
            syncPlaybackRef.current = transitionSyncPlaybackState(
              syncPlaybackRef.current,
              "queue_ended"
            ).next;
            setIsPlayingState(false);
            if (queuePositionRef.current >= playableQueueRef.current.length - 1) {
              onLastTrackEndedRef.current?.();
            }
            advanceQueue();
          } else if (
            data === state.PAUSED ||
            data === state.BUFFERING ||
            data === state.CUED ||
            data === state.UNSTARTED
          ) {
            setIsPlaying(false);
          }
        }
      },
      () =>
        reportError(
          "Could not connect to the YouTube controls. Use the video player’s Play button or open the listening link."
        )
    );

    return () => {
      cancelled = true;
      ytPlayerRef.current = null;
      pendingYoutubeRef.current = null;
      loadedVideoIdRef.current = "";
      unmount();
    };
  }, [
    advanceQueue,
    enabled,
    firstYoutubeItem?.track.title,
    firstYoutubeVideoId,
    hasYoutubeTrack,
    mixId,
    mixTitle,
    notifyTrackPlaying,
    setIsPlaying,
    ytElementId
  ]);

  // Synchronize active item with the persistent <audio>, persistent YouTube player, or iframe/livepeer.
  useEffect(() => {
    if (!enabled || !currentItem || !currentSource) {
      audioRef.current?.pause();
      ytPlayerRef.current?.pauseVideo?.();
      setPlayerReady(false);
      return;
    }

    if (currentSource.kind === "pinata") {
      ytPlayerRef.current?.pauseVideo?.();
      const audio = audioRef.current;
      const audioUrl = pinataUrlForItem(currentItem);
      if (!audio || !audioUrl) return;
      const sourceKey = `${currentItem.trackIndex}:${audioUrl}`;
      if (audioSourceKeyRef.current !== sourceKey) {
        audioSourceKeyRef.current = sourceKey;
        audio.src = audioUrl;
        audio.load();
      }
      setPlayerReady(true);
      setError(null);
      if (syncPlaybackRef.current.pendingAutoplay) {
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "play"
        ).next;
        void audio.play().catch((err) => {
          if (!syncPlaybackRef.current.isPlaying || isAbortPlaybackError(err)) return;
          syncPlaybackRef.current = transitionSyncPlaybackState(
            syncPlaybackRef.current,
            "reset"
          ).next;
          setIsPlayingState(false);
          setError({
            title: currentItem.track.title,
            artist: currentItem.track.artist,
            message: "Playback was blocked by the browser."
          });
        });
      }
      return;
    }

    audioRef.current?.pause();

    if (currentSource.kind === "youtube") {
      const videoId = currentSource.youtubeVideoId;
      if (!videoId) return;
      const autoplay = syncPlaybackRef.current.pendingAutoplay;
      const player = ytPlayerRef.current;
      if (player) {
        if (loadedVideoIdRef.current !== videoId) {
          loadedVideoIdRef.current = videoId;
          if (autoplay) {
            syncPlaybackRef.current = transitionSyncPlaybackState(
              syncPlaybackRef.current,
              "play"
            ).next;
            player.loadVideoById?.(videoId);
          } else {
            player.cueVideoById?.(videoId);
          }
        } else if (autoplay) {
          syncPlaybackRef.current = transitionSyncPlaybackState(
            syncPlaybackRef.current,
            "play"
          ).next;
          player.playVideo?.();
        }
        setPlayerReady(true);
        setError(null);
      } else {
        pendingYoutubeRef.current = { videoId, autoplay };
        setPlayerReady(false);
      }
      return;
    }

    ytPlayerRef.current?.pauseVideo?.();
    if (currentSource.kind === "iframe" || currentSource.kind === "livepeer") {
      setPlayerReady(true);
      setError(null);
      if (currentSource.kind === "livepeer" && syncPlaybackRef.current.pendingAutoplay) {
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "play"
        ).next;
        setIsPlayingState(true);
        notifyTrackPlaying(currentItem.trackIndex);
      }
    }
  }, [currentItem, currentSource, enabled, notifyTrackPlaying]);

  // Poll YouTube progress while playing.
  useEffect(() => {
    if (!enabled || currentSourceKind !== "youtube" || !isPlaying) return;
    const tick = window.setInterval(() => {
      const player = ytPlayerRef.current;
      if (!player) return;
      const nextTime = player.getCurrentTime?.() ?? 0;
      const nextDuration = player.getDuration?.() ?? 0;
      setCurrentTime(Number.isFinite(nextTime) ? nextTime : 0);
      setDuration(Number.isFinite(nextDuration) ? nextDuration : 0);
    }, 500);
    return () => window.clearInterval(tick);
  }, [currentSourceKind, enabled, isPlaying]);

  const play = useCallback(() => {
    const activeItem = currentItemRef.current;
    const activeSource = activeItem?.source ?? null;
    if (!activeItem || !activeSource) return;

    if (activeSource.kind === "youtube") {
      const videoId = activeSource.youtubeVideoId ?? "";
      const player = ytPlayerRef.current;
      if (!player?.playVideo) {
        syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "play", {
          deferredAutoplay: true
        }).next;
        if (videoId) pendingYoutubeRef.current = { videoId, autoplay: true };
        return;
      }
      syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "play").next;
      setError(null);
      if (videoId && loadedVideoIdRef.current !== videoId) {
        loadedVideoIdRef.current = videoId;
        player.loadVideoById?.(videoId);
      } else {
        player.playVideo();
      }
      return;
    }

    setError(null);
    if (activeSource.kind === "pinata") {
      const audio = audioRef.current;
      const audioUrl = pinataUrlForItem(activeItem);
      if (!audio || !audioUrl) {
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "reset"
        ).next;
        setIsPlayingState(false);
        setError({
          title: activeItem.track.title,
          artist: activeItem.track.artist,
          message: "Audio is still loading. Please try again in a moment."
        });
        return;
      }
      const sourceKey = `${activeItem.trackIndex}:${audioUrl}`;
      if (audioSourceKeyRef.current !== sourceKey) {
        audioSourceKeyRef.current = sourceKey;
        audio.src = audioUrl;
        audio.load();
      }
      syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "play").next;
      void audio.play().catch((err) => {
        if (!syncPlaybackRef.current.isPlaying || isAbortPlaybackError(err)) return;
        syncPlaybackRef.current = transitionSyncPlaybackState(
          syncPlaybackRef.current,
          "reset"
        ).next;
        setIsPlayingState(false);
        setError({
          title: activeItem.track.title,
          artist: activeItem.track.artist,
          message: "Playback was blocked by the browser."
        });
      });
      return;
    }

    if (activeSource.kind === "livepeer") {
      syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "play").next;
      setIsPlayingState(true);
      notifyTrackPlaying(activeItem.trackIndex);
    }
  }, [notifyTrackPlaying]);

  useEffect(() => {
    if (!playerReady || !syncPlaybackRef.current.pendingAutoplay) return;
    syncPlaybackRef.current = {
      ...syncPlaybackRef.current,
      pendingAutoplay: false
    };
    play();
  }, [playerReady, play]);

  const pause = useCallback(() => {
    syncPlaybackRef.current = transitionSyncPlaybackState(syncPlaybackRef.current, "pause").next;
    if (pendingYoutubeRef.current) {
      pendingYoutubeRef.current = { ...pendingYoutubeRef.current, autoplay: false };
    }
    setIsPlayingState(false);
    ytPlayerRef.current?.pauseVideo?.();
    audioRef.current?.pause();
  }, []);

  const togglePlay = useCallback(() => {
    if (resolvePlaybackToggleIntent(syncPlaybackRef.current) === "pause") {
      pause();
    } else {
      play();
    }
  }, [pause, play]);

  const playTrack = useCallback(
    (trackIndex: number) => {
      const list = playableQueueRef.current;
      const position = list.findIndex((item) => item.trackIndex === trackIndex);
      if (position < 0) return;
      if (position === queuePositionRef.current) {
        play();
        return;
      }
      const target = list[position] ?? null;
      pause();
      queuePositionRef.current = position;
      currentItemRef.current = target;
      setError(null);
      syncPlaybackRef.current = transitionSyncPlaybackState(
        syncPlaybackRef.current,
        "queue_autoplay"
      ).next;
      setIsPlayingState(false);
      setCurrentTime(0);
      setDuration(0);
      setPlayerReady(target?.source.kind === "iframe" || target?.source.kind === "livepeer");
      setQueuePosition(position);
    },
    [pause, play]
  );

  const seek = useCallback((seconds: number) => {
    if (!Number.isFinite(seconds)) return;
    const safe = Math.max(0, seconds);
    const activeSource = currentItemRef.current?.source ?? null;
    if (activeSource?.kind === "pinata" && audioRef.current) {
      audioRef.current.currentTime = safe;
      setCurrentTime(safe);
      return;
    }
    if (activeSource?.kind === "youtube" && ytPlayerRef.current?.seekTo) {
      ytPlayerRef.current.seekTo(safe, true);
      setCurrentTime(safe);
    }
  }, []);

  const canPrevious = queuePosition > 0;
  const canNext = queuePosition < playableQueue.length - 1;

  useMediaSession({
    enabled: Boolean(enabled && mediaSessionEnabled && currentItem),
    title: currentItem?.track.title ?? mixTitle ?? "Creative Mixtape",
    artist: currentItem?.track.artist,
    album: mixTitle ?? "Creative Mixtape",
    isPlaying,
    position: currentTime,
    duration,
    onPlay: play,
    onPause: pause,
    onPrevious: canPrevious ? previous : undefined,
    onNext: canNext ? skip : undefined,
    onSeek: currentSourceKind === "pinata" || currentSourceKind === "youtube" ? seek : undefined
  });

  const nowPlaying = currentItem?.track ?? null;
  const canPlay = playableQueue.length > 0;
  const showYoutubeEmbed = currentSourceKind === "youtube" && Boolean(ytElementId);
  const iframeUrl = currentSourceKind === "iframe" ? currentSource?.iframeUrl : undefined;
  const livepeerPlaybackId =
    currentSourceKind === "livepeer" ? currentSource?.livepeerPlaybackId : undefined;

  return {
    queue,
    playableQueue,
    queuePosition,
    currentTrackIndex,
    currentItem,
    currentSourceKind,
    nowPlaying,
    isPlaying,
    playerReady,
    canPlay,
    canPrevious,
    canNext,
    currentTime,
    duration,
    hasYoutubeTrack,
    audioElement,
    error,
    showYoutubeEmbed,
    iframeUrl,
    livepeerPlaybackId,
    ytPlayerRef,
    iframeRef,
    setIsPlaying,
    play,
    pause,
    togglePlay,
    playTrack,
    skip,
    previous,
    seek,
    setQueuePosition,
    youtubeVideoIdForCurrent:
      currentSource?.youtubeVideoId ?? youtubeVideoId(currentItem?.track.youtubeUrl ?? "")
  };
}

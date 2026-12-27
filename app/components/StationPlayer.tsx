"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getSegmentYoutubeVideoId,
  isStationSegmentPlayable,
  nextStationIndex,
  prevStationIndex,
  shouldContinueAfterError,
  type StationSegment,
} from "../../lib/station-playback";
import { mountYoutubePlayer } from "../../lib/youtube-iframe-api";
import { useCastOutput } from "../hooks/useCastOutput";
import { useMediaSession } from "../hooks/useMediaSession";
import { useWakeLock } from "../hooks/useWakeLock";

type StationYtPlayer = {
  loadVideoById?: (videoId: string) => void;
  cueVideoById?: (videoId: string) => void;
  playVideo?: () => void;
  pauseVideo?: () => void;
  seekTo?: (seconds: number, allowSeekAhead?: boolean) => void;
  getVideoData?: () => { video_id?: string };
  getPlayerState?: () => number;
  destroy?: () => void;
};

type Props = {
  stationName: string;
  segments: StationSegment[];
  /** Accepted for caller compatibility; live origin is read from window.location.origin on mount. */
  embedOrigin?: string;
  /** Attempt autoplay on mount (browsers may still require one initial tap before unmuted audio). */
  autoStart?: boolean;
};

const TEXT_CARD_DURATION_MS = 12_000;
const IFRAME_EMBED_FALLBACK_MS = 180_000;
const YOUTUBE_AUTOPLAY_VERIFY_MS = 4_000;
const ERROR_SKIP_DELAY_MS = 400;

export default function StationPlayer({
  stationName,
  segments,
  autoStart = true,
}: Props) {
  const queue = useMemo(() => segments.filter(isStationSegmentPlayable), [segments]);
  const firstYoutubeSegment = useMemo(
    () => queue.find((segment) => Boolean(getSegmentYoutubeVideoId(segment))) ?? null,
    [queue]
  );
  const initialYoutubeVideoId = getSegmentYoutubeVideoId(firstYoutubeSegment);
  const hasYoutube = Boolean(initialYoutubeVideoId);

  const [index, setIndex] = useState(0);
  const [started, setStarted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [stationNotice, setStationNotice] = useState("");
  const [playbackNonce, setPlaybackNonce] = useState(0);
  const [iframeReloadKey, setIframeReloadKey] = useState(0);
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null);

  const audioRef = useRef<HTMLAudioElement>(null);
  const wakeLock = useWakeLock();
  const castOutput = useCastOutput({ mediaElement: audioEl });
  const ytHostRef = useRef<HTMLDivElement>(null);
  const ytPlayerRef = useRef<StationYtPlayer | null>(null);
  const pendingYoutubeRef = useRef<{ videoId: string; autoplay: boolean } | null>(null);
  const loadedVideoIdRef = useRef<string>("");
  const textTimerRef = useRef<number | null>(null);
  const errorSkipTimerRef = useRef<number | null>(null);
  const youtubeVerifyRef = useRef<number | null>(null);
  const audioSourceKeyRef = useRef("");
  const lastAudioSegmentIdRef = useRef<number | null>(null);

  // Live refs so persistent YT.Player callbacks always observe fresh state.
  const queueRef = useRef(queue);
  const indexRef = useRef(index);
  const startedRef = useRef(started);
  const consecutiveErrorsRef = useRef(0);
  const currentRef = useRef<StationSegment | null>(null);

  const safeIndex = queue.length === 0 ? 0 : index % queue.length;
  const current = queue[safeIndex] ?? null;

  queueRef.current = queue;
  indexRef.current = safeIndex;
  startedRef.current = started;
  currentRef.current = current;

  const clearYoutubeVerifyTimer = useCallback(() => {
    if (youtubeVerifyRef.current !== null) {
      window.clearTimeout(youtubeVerifyRef.current);
      youtubeVerifyRef.current = null;
    }
  }, []);

  const clearErrorSkipTimer = useCallback(() => {
    if (errorSkipTimerRef.current !== null) {
      window.clearTimeout(errorSkipTimerRef.current);
      errorSkipTimerRef.current = null;
    }
  }, []);

  const clearTextTimer = useCallback(() => {
    if (textTimerRef.current !== null) {
      window.clearTimeout(textTimerRef.current);
      textTimerRef.current = null;
    }
  }, []);

  const scheduleYoutubeAutoplayVerify = useCallback(
    (segmentId: number) => {
      clearYoutubeVerifyTimer();
      youtubeVerifyRef.current = window.setTimeout(() => {
        youtubeVerifyRef.current = null;
        if (!startedRef.current) return;
        if (currentRef.current?.id !== segmentId) return;
        const playerState = ytPlayerRef.current?.getPlayerState?.();
        // YT.PlayerState: PLAYING = 1, BUFFERING = 3
        if (playerState === 1 || playerState === 3) return;
        setAutoplayBlocked(true);
        setIsPlaying(false);
        setStationNotice("Tap Start or Play once to enable continuous 24/7 radio playback.");
      }, YOUTUBE_AUTOPLAY_VERIFY_MS);
    },
    [clearYoutubeVerifyTimer]
  );

  const advance = useCallback(() => {
    clearErrorSkipTimer();
    clearTextTimer();
    clearYoutubeVerifyTimer();
    const len = queueRef.current.length;
    if (len === 0) return;
    if (len === 1) {
      const only = queueRef.current[0];
      const videoId = getSegmentYoutubeVideoId(only);
      if (videoId && ytPlayerRef.current) {
        ytPlayerRef.current.seekTo?.(0, true);
        ytPlayerRef.current.playVideo?.();
        return;
      }
      const isOnlyIframe =
        only.kind === "music" &&
        only.song?.embedSourceKind === "iframe_allowed" &&
        Boolean(only.song.embedIframeUrl);
      if (isOnlyIframe) {
        setIframeReloadKey((n) => n + 1);
        setPlaybackNonce((n) => n + 1);
        return;
      }
      const onlyAudioUrl = audioPlayableUrl(only);
      if (onlyAudioUrl && audioRef.current) {
        audioRef.current.currentTime = 0;
        void audioRef.current.play().catch(() => setAutoplayBlocked(true));
        return;
      }
      if (only.kind === "text") {
        setPlaybackNonce((n) => n + 1);
      }
      return;
    }
    setIndex((prev) => nextStationIndex(prev, len));
    setPlaybackNonce((n) => n + 1);
  }, [clearErrorSkipTimer, clearTextTimer, clearYoutubeVerifyTimer]);

  const handleTrackError = useCallback(
    (label: string) => {
      clearYoutubeVerifyTimer();
      clearErrorSkipTimer();
      consecutiveErrorsRef.current += 1;
      const len = queueRef.current.length;
      if (shouldContinueAfterError(consecutiveErrorsRef.current, len)) {
        setStationNotice(`Skipped unavailable track: ${label}`);
        errorSkipTimerRef.current = window.setTimeout(() => {
          errorSkipTimerRef.current = null;
          advance();
        }, ERROR_SKIP_DELAY_MS);
      } else {
        setIsPlaying(false);
        setStationNotice("No playable tracks are currently available on this station.");
      }
    },
    [advance, clearErrorSkipTimer, clearYoutubeVerifyTimer]
  );

  const pauseAudio = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
  }, []);

  const beginPlayback = useCallback(() => {
    startedRef.current = true;
    setStarted(true);
    setAutoplayBlocked(false);
    setStationNotice("");
    const audio = audioRef.current;
    if (audio) {
      audio.muted = false;
      audio.volume = 1;
    }
  }, []);

  const pauseStation = useCallback(() => {
    clearYoutubeVerifyTimer();
    clearTextTimer();
    clearErrorSkipTimer();
    startedRef.current = false;
    setStarted(false);
    setIsPlaying(false);
    ytPlayerRef.current?.pauseVideo?.();
    pauseAudio();
  }, [clearErrorSkipTimer, clearTextTimer, clearYoutubeVerifyTimer, pauseAudio]);

  const startOrResume = useCallback(() => {
    beginPlayback();
    consecutiveErrorsRef.current = 0;
    const active = currentRef.current;
    const videoId = getSegmentYoutubeVideoId(active);
    if (videoId && active) {
      const player = ytPlayerRef.current;
      if (player) {
        if (loadedVideoIdRef.current !== videoId) {
          loadedVideoIdRef.current = videoId;
          player.loadVideoById?.(videoId);
        } else {
          player.playVideo?.();
        }
        scheduleYoutubeAutoplayVerify(active.id);
      } else {
        pendingYoutubeRef.current = { videoId, autoplay: true };
      }
      return;
    }
    setPlaybackNonce((n) => n + 1);
  }, [beginPlayback, scheduleYoutubeAutoplayVerify]);

  const skipNext = useCallback(() => {
    beginPlayback();
    consecutiveErrorsRef.current = 0;
    advance();
  }, [advance, beginPlayback]);

  const skipPrev = useCallback(() => {
    clearErrorSkipTimer();
    clearTextTimer();
    clearYoutubeVerifyTimer();
    beginPlayback();
    consecutiveErrorsRef.current = 0;
    const len = queueRef.current.length;
    if (len <= 1) return;
    setIndex((prev) => prevStationIndex(prev, len));
    setPlaybackNonce((n) => n + 1);
  }, [beginPlayback, clearErrorSkipTimer, clearTextTimer, clearYoutubeVerifyTimer]);

  useEffect(() => {
    const audio = audioRef.current;
    setAudioEl(audio);
    if (!audio) return;
    audio.setAttribute("x-webkit-airplay", "allow");
    if ("disableRemotePlayback" in audio) {
      audio.disableRemotePlayback = false;
    }
  }, [queue.length]);

  useMediaSession({
    enabled: Boolean(current && queue.length > 0),
    title: current?.title || segmentLabel(current) || stationName,
    artist: current?.song?.artist || stationName,
    album: stationName,
    isPlaying,
    onPlay: startOrResume,
    onPause: pauseStation,
    onPrevious: queue.length > 1 ? skipPrev : undefined,
    onNext: queue.length > 1 ? skipNext : undefined
  });

  const selectSegment = useCallback(
    (segmentIndex: number) => {
      clearErrorSkipTimer();
      clearTextTimer();
      clearYoutubeVerifyTimer();
      consecutiveErrorsRef.current = 0;
      beginPlayback();
      setIndex(segmentIndex);
      setPlaybackNonce((n) => n + 1);
    },
    [beginPlayback, clearErrorSkipTimer, clearTextTimer, clearYoutubeVerifyTimer]
  );

  // Mount ONE persistent YT.Player iframe for the lifetime of the station so
  // browser autoplay permission stays granted across back-to-back tracks.
  useEffect(() => {
    if (!hasYoutube || !initialYoutubeVideoId) return;
    const shell = ytHostRef.current;
    if (!shell) return;

    let cancelled = false;
    loadedVideoIdRef.current = initialYoutubeVideoId;

    const unmount = mountYoutubePlayer(
      shell,
      initialYoutubeVideoId,
      `${stationName} radio player`,
      {
        onReady: ({ target }) => {
          if (cancelled) return;
          const player = target as StationYtPlayer;
          ytPlayerRef.current = player;

          const pending = pendingYoutubeRef.current;
          pendingYoutubeRef.current = null;
          if (pending) {
            if (loadedVideoIdRef.current !== pending.videoId) {
              loadedVideoIdRef.current = pending.videoId;
              if (pending.autoplay) player.loadVideoById?.(pending.videoId);
              else player.cueVideoById?.(pending.videoId);
            } else if (pending.autoplay) {
              player.playVideo?.();
            }
            if (pending.autoplay && currentRef.current) {
              scheduleYoutubeAutoplayVerify(currentRef.current.id);
            }
            return;
          }

          if (startedRef.current && currentRef.current) {
            const activeVideoId = getSegmentYoutubeVideoId(currentRef.current);
            if (activeVideoId) {
              if (loadedVideoIdRef.current !== activeVideoId) {
                loadedVideoIdRef.current = activeVideoId;
                player.loadVideoById?.(activeVideoId);
              } else {
                player.playVideo?.();
              }
              scheduleYoutubeAutoplayVerify(currentRef.current.id);
            }
          }
        },
        onStateChange: ({ data }) => {
          if (cancelled) return;
          // YT.PlayerState: ENDED=0, PLAYING=1, PAUSED=2, BUFFERING=3
          if (data === 1) {
            clearYoutubeVerifyTimer();
            consecutiveErrorsRef.current = 0;
            startedRef.current = true;
            setStarted(true);
            setIsPlaying(true);
            setAutoplayBlocked(false);
            setStationNotice("");
          } else if (data === 3) {
            clearYoutubeVerifyTimer();
          } else if (data === 2) {
            setIsPlaying(false);
          } else if (data === 0) {
            setIsPlaying(false);
            if (!startedRef.current) return;
            if (queueRef.current.length === 1) {
              ytPlayerRef.current?.seekTo?.(0, true);
              ytPlayerRef.current?.playVideo?.();
            } else {
              advance();
            }
          }
        },
        onError: () => {
          if (cancelled) return;
          const label = currentRef.current?.title || segmentLabel(currentRef.current) || "YouTube track";
          handleTrackError(label);
        },
        onAutoplayBlocked: () => {
          if (cancelled) return;
          clearYoutubeVerifyTimer();
          setAutoplayBlocked(true);
          setIsPlaying(false);
          setStationNotice("Tap Start or Play once to enable continuous 24/7 radio playback.");
        },
      },
      () => {
        if (cancelled) return;
        setAutoplayBlocked(true);
        setStationNotice("YouTube controls took longer than expected. Tap Play in the player or press Next.");
      },
      { autoplay: autoStart }
    );

    return () => {
      cancelled = true;
      ytPlayerRef.current = null;
      pendingYoutubeRef.current = null;
      loadedVideoIdRef.current = "";
      clearYoutubeVerifyTimer();
      unmount();
    };
  }, [
    advance,
    autoStart,
    clearYoutubeVerifyTimer,
    handleTrackError,
    hasYoutube,
    initialYoutubeVideoId,
    scheduleYoutubeAutoplayVerify,
    stationName,
  ]);

  // Honor autoStart once on mount.
  const autoStartAppliedRef = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStartAppliedRef.current || queue.length === 0) return;
    autoStartAppliedRef.current = true;
    startedRef.current = true;
    setStarted(true);
    setPlaybackNonce((n) => n + 1);
  }, [autoStart, queue.length]);

  // Coordinate active segment playback across persistent YouTube player, audio, iframe, and text cards.
  useEffect(() => {
    clearTextTimer();
    clearYoutubeVerifyTimer();
    if (!current) return;

    const videoId = getSegmentYoutubeVideoId(current);
    if (videoId) {
      pauseAudio();
      const player = ytPlayerRef.current;
      if (player) {
        if (startedRef.current) {
          if (loadedVideoIdRef.current !== videoId) {
            loadedVideoIdRef.current = videoId;
            player.loadVideoById?.(videoId);
          } else {
            player.playVideo?.();
          }
          scheduleYoutubeAutoplayVerify(current.id);
        } else if (loadedVideoIdRef.current !== videoId) {
          loadedVideoIdRef.current = videoId;
          player.cueVideoById?.(videoId);
        }
      } else {
        pendingYoutubeRef.current = { videoId, autoplay: startedRef.current };
      }
      return;
    }

    // Non-YouTube segment: pause persistent YouTube player without unmounting it.
    ytPlayerRef.current?.pauseVideo?.();

    if (!startedRef.current) return;

    if (
      current.kind === "music" &&
      current.song?.embedIframeUrl &&
      current.song.embedSourceKind === "iframe_allowed"
    ) {
      pauseAudio();
      const durationMs = current.durationSeconds
        ? current.durationSeconds * 1000
        : IFRAME_EMBED_FALLBACK_MS;
      textTimerRef.current = window.setTimeout(advance, durationMs);
      return;
    }

    const url = audioPlayableUrl(current);
    if (url) {
      const audio = audioRef.current;
      if (!audio) return;
      audio.muted = false;
      audio.volume = 1;
      const sourceKey = `${current.id}:${url}`;
      if (audioSourceKeyRef.current !== sourceKey) {
        audioSourceKeyRef.current = sourceKey;
        audio.src = url;
        audio.load();
      } else if (lastAudioSegmentIdRef.current !== current.id) {
        audio.currentTime = 0;
      }
      lastAudioSegmentIdRef.current = current.id;
      const tryPlay = () => {
        void audio
          .play()
          .then(() => {
            consecutiveErrorsRef.current = 0;
            setIsPlaying(true);
            setAutoplayBlocked(false);
            setStationNotice("");
          })
          .catch(() => {
            setIsPlaying(false);
            setAutoplayBlocked(true);
            setStationNotice("Tap Start once to enable continuous 24/7 radio playback.");
          });
      };
      if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) tryPlay();
      else {
        audio.addEventListener("canplay", tryPlay, { once: true });
        tryPlay();
      }
      return;
    }

    if (current.kind === "text") {
      pauseAudio();
      textTimerRef.current = window.setTimeout(advance, TEXT_CARD_DURATION_MS);
    }
  }, [
    advance,
    clearTextTimer,
    clearYoutubeVerifyTimer,
    current,
    pauseAudio,
    playbackNonce,
    scheduleYoutubeAutoplayVerify,
  ]);

  // Cleanup timers on unmount.
  useEffect(() => {
    return () => {
      clearYoutubeVerifyTimer();
      clearErrorSkipTimer();
      clearTextTimer();
    };
  }, [clearErrorSkipTimer, clearTextTimer, clearYoutubeVerifyTimer]);

  if (queue.length === 0) {
    return (
      <div className="player-empty">
        <p>No segments yet. The host hasn’t programmed this station.</p>
      </div>
    );
  }

  const isYoutube = Boolean(getSegmentYoutubeVideoId(current));
  const isMusicIframe =
    current?.kind === "music" &&
    current.song?.embedSourceKind === "iframe_allowed" &&
    Boolean(current.song.embedIframeUrl);

  return (
    <div className="station-player">
      <div className="station-controls">
        <button className="secondary-button" onClick={skipPrev} type="button" disabled={queue.length <= 1}>
          ⏮ Prev
        </button>
        {isPlaying && !autoplayBlocked ? (
          <button className="start-station" onClick={pauseStation} type="button">
            ⏸ Pause {stationName}
          </button>
        ) : (
          <button className="start-station" onClick={startOrResume} type="button">
            ▶ {autoplayBlocked || started ? `Resume ${stationName}` : `Start ${stationName}`}
          </button>
        )}
        <button className="secondary-button" onClick={skipNext} type="button" disabled={queue.length <= 1}>
          Next ⏭
        </button>
        {castOutput.canCastDirectMedia && !isYoutube && !isMusicIframe ? (
          <button
            className="secondary-button"
            onClick={() => void castOutput.promptCast()}
            type="button"
          >
            {castOutput.castLabel}
          </button>
        ) : null}
        {wakeLock.supported ? (
          <button
            aria-pressed={wakeLock.enabled}
            className={wakeLock.enabled ? "secondary-button mt-wake-btn mt-wake-btn-active" : "secondary-button mt-wake-btn"}
            onClick={wakeLock.toggle}
            type="button"
          >
            {wakeLock.enabled ? "Screen awake" : "Keep awake"}
          </button>
        ) : null}
        <span className="station-live-meta">
          24/7 Continuous Radio · Track {safeIndex + 1} of {queue.length}
        </span>
      </div>

      {castOutput.statusMessage ? (
        <p className="station-status" role="status">
          {castOutput.statusMessage}
        </p>
      ) : null}

      {stationNotice ? (
        <p className="station-status" role="status">
          {stationNotice}
        </p>
      ) : null}

      <div className="now-playing">
        <p className="eyebrow">Now playing</p>
        <h3>{current?.title || segmentLabel(current)}</h3>
        {current?.song ? <small>{`${current.song.artist} — ${current.song.title}`}</small> : null}
        {current?.kind === "text" ? <p className="text-card">{current.body}</p> : null}
      </div>

      <div className="player-stage">
        {hasYoutube ? (
          <div
            ref={ytHostRef}
            className="station-yt-host"
            style={{ display: isYoutube ? "block" : "none" }}
            suppressHydrationWarning
          />
        ) : null}
        {isMusicIframe && current?.song?.embedIframeUrl ? (
          <iframe
            key={`embed-${current.id}-${iframeReloadKey}`}
            allow="encrypted-media; fullscreen"
            className="station-music-embed"
            loading="lazy"
            referrerPolicy="strict-origin-when-cross-origin"
            sandbox="allow-scripts allow-same-origin allow-presentation"
            src={current.song.embedIframeUrl}
            title="station music embed"
          />
        ) : null}
        <audio
          ref={audioRef}
          controls={!isYoutube && !isMusicIframe}
          playsInline
          onPlay={() => {
            consecutiveErrorsRef.current = 0;
            startedRef.current = true;
            setStarted(true);
            setIsPlaying(true);
            setAutoplayBlocked(false);
          }}
          onPause={() => setIsPlaying(false)}
          onEnded={() => {
            const len = queueRef.current.length;
            const nextIdx = nextStationIndex(indexRef.current, len);
            const nextSeg = len > 0 ? queueRef.current[nextIdx] : undefined;
            const nextUrl = nextSeg ? audioPlayableUrl(nextSeg) : "";
            const audio = audioRef.current;
            if (nextSeg && nextUrl && audio && !getSegmentYoutubeVideoId(nextSeg)) {
              const sourceKey = `${nextSeg.id}:${nextUrl}`;
              audioSourceKeyRef.current = sourceKey;
              lastAudioSegmentIdRef.current = nextSeg.id;
              audio.src = nextUrl;
              audio.load();
              void audio.play().catch(() => {
                setIsPlaying(false);
                setAutoplayBlocked(true);
              });
              advance();
              return;
            }
            setIsPlaying(false);
            advance();
          }}
          onError={() => {
            const c = currentRef.current;
            if (c?.kind === "text" && c.body?.trim()) {
              clearTextTimer();
              textTimerRef.current = window.setTimeout(advance, TEXT_CARD_DURATION_MS);
            } else {
              handleTrackError(c?.title || segmentLabel(c) || "Audio segment");
            }
          }}
        />
      </div>

      <ol className="queue">
        {queue.map((segment, segmentIndex) => (
          <li key={segment.id} className={segmentIndex === safeIndex ? "active" : ""}>
            <button onClick={() => selectSegment(segmentIndex)} type="button">
              <span className="queue-kind">{segment.kind}</span>
              <span>{segment.title || segmentLabel(segment)}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

function segmentLabel(segment: StationSegment | null): string {
  if (!segment) return "";
  switch (segment.kind) {
    case "music":
      return segment.song ? `${segment.song.artist} — ${segment.song.title}` : "Music";
    case "voice":
      return "Voice update";
    case "upload":
      return "Audio clip";
    case "text":
      return "News card";
    case "podcast":
      return "Podcast episode";
    default:
      return "Segment";
  }
}

function audioPlayableUrl(segment: StationSegment): string {
  if (segment.kind === "music") {
    if (segment.song?.youtubeUrl) return "";
    return segment.audioUrl;
  }
  return segment.audioUrl;
}

"use client";

import type { Src } from "@livepeer/core/media";
import { Container, Root, Video } from "@livepeer/react/player";
import { useEffect, useRef } from "react";

type Props = {
  playbackId: string;
  isPlaying: boolean;
  showControls?: boolean;
  onTimeUpdate?: (current: number, duration: number) => void;
  onPlayingChange?: (playing: boolean) => void;
  onMediaElement?: (el: HTMLVideoElement | null) => void;
};

export default function LivepeerSongBridge({
  playbackId,
  isPlaying,
  showControls = false,
  onTimeUpdate,
  onPlayingChange,
  onMediaElement
}: Props) {
  const shellRef = useRef<HTMLDivElement>(null);
  const hlsSrc = `https://livepeercdn.com/hls/${playbackId}/index.m3u8` as `${string}m3u8`;
  const livepeerSrc = { type: "hls", src: hlsSrc } as Src;

  useEffect(() => {
    const video = shellRef.current?.querySelector("video") ?? null;
    if (video) {
      video.setAttribute("x-webkit-airplay", "allow");
      if ("disableRemotePlayback" in video) {
        video.disableRemotePlayback = false;
      }
    }
    onMediaElement?.(video);
    return () => {
      onMediaElement?.(null);
    };
  }, [onMediaElement, playbackId]);

  useEffect(() => {
    const video = shellRef.current?.querySelector("video");
    if (!video) return;

    if (isPlaying) {
      void video.play().catch(() => onPlayingChange?.(false));
    } else {
      video.pause();
    }
  }, [isPlaying, onPlayingChange, playbackId]);

  useEffect(() => {
    const video = shellRef.current?.querySelector("video");
    if (!video) return;

    const onTime = () => onTimeUpdate?.(video.currentTime, video.duration || 0);
    const onPlay = () => onPlayingChange?.(true);
    const onPause = () => onPlayingChange?.(false);

    video.addEventListener("timeupdate", onTime);
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    return () => {
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
    };
  }, [onPlayingChange, onTimeUpdate, playbackId]);

  return (
    <div
      className={showControls ? "song-livepeer-visible" : "song-livepeer-shell"}
      ref={shellRef}
    >
      <Root src={[livepeerSrc]}>
        <Container>
          <Video controls={showControls} playsInline />
        </Container>
      </Root>
    </div>
  );
}

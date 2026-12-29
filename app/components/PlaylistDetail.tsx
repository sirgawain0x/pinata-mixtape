"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { Mix } from "../mixtape-app";
import { useCastOutput } from "../hooks/useCastOutput";
import { useMixPlayback } from "../hooks/useMixPlayback";
import { useWakeLock } from "../hooks/useWakeLock";
import { resolvePlaybackSource } from "../../lib/song-playback";
import { isYoutubeSearchUrl } from "../../lib/recording-links";
import { isTrackHiddenFromPublicPlayback } from "../../lib/track-playback-policy";
import CassettePlayer from "./CassettePlayer";
import LivepeerSongBridge from "./LivepeerSongBridge";
import { PlaylistArt } from "./MixtapeIcons";
import TvCastDialog from "./TvCastDialog";

export default function PlaylistDetail({
  mix,
  trackIndex,
  canEdit,
  signedIn,
  embedded = false,
  onEdit
}: {
  mix: Mix;
  trackIndex: number;
  canEdit: boolean;
  signedIn: boolean;
  embedded?: boolean;
  onEdit?: () => void;
}) {
  const playback = useMixPlayback({
    tracks: mix.tracks,
    mixId: mix.id,
    mixTitle: mix.title,
    ytElementId: `mt-youtube-${mix.id}`,
    initialTrackIndex: trackIndex,
    fallbackToFirstPlayable: false
  });
  const wakeLock = useWakeLock();
  const [livepeerVideoEl, setLivepeerVideoEl] = useState<HTMLVideoElement | null>(null);
  const castOutput = useCastOutput({
    mediaElement: playback.livepeerPlaybackId ? livepeerVideoEl : playback.audioElement
  });
  const [castOpen, setCastOpen] = useState(false);
  const [shareStatus, setShareStatus] = useState("");
  const [origin, setOrigin] = useState("");
  const playerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
  }, []);

  const active = playback.nowPlaying ?? mix.tracks[trackIndex] ?? mix.tracks[0];
  const outboundUrl = active ? resolvePlaybackSource(active).outboundUrl : undefined;
  const outboundLabel = isYoutubeSearchUrl(outboundUrl)
    ? "Search YouTube"
    : "Open listening link";
  const showVideo = playback.showYoutubeEmbed || Boolean(playback.livepeerPlaybackId);
  const showCassette = playback.currentSourceKind === "pinata" || showVideo;
  const playerLayout = showVideo ? "cassette-video" : showCassette ? "cassette" : "embed";

  const tvHref = mix.slug && mix.isPublic ? `/m/${mix.slug}/tv` : `/?mix=${mix.id}&view=broadcast`;
  const tvAbsoluteUrl = origin ? `${origin}/app${tvHref}` : `/app${tvHref}`;

  function selectTrack(index: number) {
    const position = playback.playableQueue.findIndex((item) => item.trackIndex === index);
    if (position < 0) return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    playerRef.current?.scrollIntoView({
      block: "nearest",
      behavior: reducedMotion ? "auto" : "smooth"
    });
    if (position === playback.queuePosition && playback.playerReady) {
      if (playback.currentSourceKind !== "iframe") playback.togglePlay();
      return;
    }
    playback.playTrack(index);
  }

  async function share() {
    try {
      const url = new URL(window.location.href);
      if (mix.slug && mix.isPublic) {
        url.pathname = `/app/m/${mix.slug}`;
        url.search = "";
      }
      await navigator.clipboard.writeText(url.toString());
      setShareStatus("Playlist link copied.");
    } catch {
      setShareStatus("Copy this page’s address to share your playlist.");
    }
  }

  const openUrl = mix.slug && mix.isPublic ? `/app/m/${mix.slug}` : `/app/?mix=${mix.id}`;

  return (
    <section className={embedded ? "mt-album mt-album-embedded" : "mt-album"}>
      {embedded ? (
        <div className="mt-section-heading mt-embed-topbar">
          <span className="mt-kicker">CREATIVE MIXTAPE</span>
          <a href={openUrl} rel="noopener noreferrer" target="_blank">
            Open on Mixtape ↗
          </a>
        </div>
      ) : (
        <div className="mt-section-heading">
          <Link href="/">← All playlists</Link>
          {signedIn ? <Link href={`/?mix=${mix.id}&view=studio`}>Open studio ↗</Link> : null}
        </div>
      )}
      <div className="mt-album-layout">
        <div className="mt-album-deck" ref={playerRef}>
          {playback.currentSourceKind ? (
            <div className="mt-player-transition" key={playerLayout}>
              {showCassette ? (
                <CassettePlayer
                  artist={active?.artist}
                  canNext={playback.canNext}
                  canPlay={playback.playerReady}
                  canPrevious={playback.canPrevious}
                  isPlaying={playback.isPlaying}
                  onNext={playback.skip}
                  onPrevious={playback.previous}
                  onToggle={playback.togglePlay}
                  title={active?.title ?? mix.title}
                  trackCount={playback.playableQueue.length}
                  trackIndex={playback.queuePosition}
                />
              ) : null}
              {playback.iframeUrl ? (
                <iframe
                  allow="autoplay; encrypted-media; fullscreen"
                  className="mt-embed"
                  ref={playback.iframeRef}
                  src={playback.iframeUrl}
                  title={`${active?.title ?? mix.title} player`}
                />
              ) : null}
              {playback.iframeUrl && outboundUrl ? (
                <a href={outboundUrl} rel="noopener noreferrer" target="_blank">
                  Open in listening service ↗
                </a>
              ) : null}
              {playback.livepeerPlaybackId ? (
                <div className="mt-video">
                  <LivepeerSongBridge
                    isPlaying={playback.isPlaying}
                    onMediaElement={setLivepeerVideoEl}
                    onPlayingChange={playback.setIsPlaying}
                    playbackId={playback.livepeerPlaybackId}
                    showControls
                  />
                </div>
              ) : null}
            </div>
          ) : null}
          {/* Keep the YouTube iframe persistently mounted outside keyed layout transitions so autoplay survives track switches. */}
          {playback.hasYoutubeTrack ? (
            <div
              className="mt-video"
              style={{ display: playback.showYoutubeEmbed ? "block" : "none" }}
            >
              <div id={`mt-youtube-${mix.id}`} />
            </div>
          ) : null}
          {!playback.currentSourceKind ? (
            <div className="mt-empty mt-playback-fallback">
              <h3>{active?.title ?? "No tracks yet"}</h3>
              <p>{active ? active.artist : "Add a track to start listening."}</p>
              {outboundUrl ? (
                <a href={outboundUrl} rel="noopener noreferrer" target="_blank">
                  {outboundLabel} ↗
                </a>
              ) : null}
            </div>
          ) : null}
          {playback.error ? (
            <div className="mt-error" role="alert">
              <p>{playback.error.message}</p>
              {outboundUrl ? (
                <a href={outboundUrl} rel="noopener noreferrer" target="_blank">
                  {outboundLabel} ↗
                </a>
              ) : null}
              {playback.queuePosition < playback.playableQueue.length - 1 ? (
                <button onClick={playback.skip} type="button">
                  Skip unavailable track
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="mt-album-info">
          <div className="mt-album-art">
            <PlaylistArt id={mix.id} title={mix.title} coverUrl={mix.coverUrl} />
          </div>
          <div className="mt-album-copy">
            <p className="mt-kicker">{mix.genre || mix.vibe || "PLAYLIST"}</p>
            <h1>{mix.title}</h1>
            <p>{mix.creators?.join(" / ") || mix.djPersona}</p>
            <span>
              {mix.tracks.length} tracks{mix.duration ? ` · ${mix.duration}` : ""}
            </span>
            <p className="mt-album-description">{mix.description}</p>
            <div className="mt-actions">
              {canEdit ? (
                <button onClick={onEdit} type="button">
                  Edit playlist
                </button>
              ) : null}
              <button onClick={() => void share()} type="button">
                Share ↗
              </button>
              {!embedded ? (
                <>
                  <Link href={tvHref}>TV / Party Mode</Link>
                  <button
                    aria-haspopup="dialog"
                    onClick={() => setCastOpen(true)}
                    type="button"
                  >
                    Cast &amp; TV
                  </button>
                  {wakeLock.supported ? (
                    <button
                      aria-pressed={wakeLock.enabled}
                      className={wakeLock.enabled ? "mt-wake-btn mt-wake-btn-active" : "mt-wake-btn"}
                      onClick={wakeLock.toggle}
                      type="button"
                    >
                      {wakeLock.enabled ? "Screen awake" : "Keep awake"}
                    </button>
                  ) : null}
                </>
              ) : null}
              {mix.creatorId ? (
                <Link href={`/?page=profile&creator=${mix.creatorId}`}>Creator profile</Link>
              ) : null}
              {mix.sourceUrl ? (
                <a href={mix.sourceUrl} rel="noopener noreferrer" target="_blank">
                  Source ↗
                </a>
              ) : null}
            </div>
            <p className="mt-note" role="status">
              {shareStatus}
            </p>
          </div>
        </div>
      </div>
      <div className="mt-section-heading">
        <h2>TRACKLIST</h2>
        <span>{String(mix.tracks.length).padStart(2, "0")} tracks</span>
      </div>
      <ol className="mt-tracklist">
        {mix.tracks.map((track, index) => {
          if (!canEdit && isTrackHiddenFromPublicPlayback(track)) return null;
          const source = resolvePlaybackSource(track);
          const playable = source.kind !== "link_only";
          const selected = playback.currentTrackIndex === index;
          const playing = selected && playback.isPlaying;
          return (
            <li
              aria-current={selected ? "true" : undefined}
              className={selected ? "mt-track-row mt-track-current" : "mt-track-row"}
              data-playing={playing || undefined}
              key={`${track.songId ?? index}-${index}`}
            >
              <button
                aria-label={`${source.kind === "iframe" ? "Open player for" : playing ? "Pause" : "Play"} ${track.title}`}
                className="mt-track-play"
                disabled={!playable}
                onClick={() => selectTrack(index)}
                type="button"
              >
                <span>{playing ? "Ⅱ" : playable ? "▶" : String(index + 1).padStart(2, "0")}</span>
                <PlaylistArt compact id={track.songId ?? index} title={track.title} />
                <span className="mt-track-name">
                  <strong>{track.title}</strong>
                  <small>{track.artist}</small>
                </span>
              </button>
              <span className="mt-track-year">{track.releaseYear}</span>
              <span>{track.duration || "—"}</span>
              {track.songId ? (
                <Link
                  aria-label={`Details for ${track.title}`}
                  className="mt-track-link"
                  href={`/songs/${track.songId}?fromMix=${mix.id}&track=${index}`}
                >
                  ↗
                </Link>
              ) : null}
              {!playable && source.outboundUrl ? (
                <a href={source.outboundUrl} rel="noopener noreferrer" target="_blank">
                  {isYoutubeSearchUrl(source.outboundUrl) ? "Find ↗" : "Listen ↗"}
                </a>
              ) : null}
            </li>
          );
        })}
      </ol>
      {mix.tracks.length === 0 ? (
        <div className="mt-empty">
          <h3>The first track is yours.</h3>
          <p>Add a song to start shaping this playlist.</p>
          {canEdit ? (
            <button onClick={onEdit} type="button">
              Add tracks
            </button>
          ) : null}
        </div>
      ) : null}
      {castOpen ? (
        <TvCastDialog
          castOutput={castOutput}
          mixTitle={mix.title}
          onClose={() => setCastOpen(false)}
          tvAbsoluteUrl={tvAbsoluteUrl}
          tvHref={tvHref}
        />
      ) : null}
    </section>
  );
}

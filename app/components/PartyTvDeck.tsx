"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MixMoment } from "../mixtape-app";
import {
  applyPartyRemoteCommands,
  type PartyQueuedCommand
} from "../../lib/mix-playback-state";
import {
  parseSavedTvPartySession,
  requestClosePartyPairing,
  resolvePartyPairingUrl,
  resolveTvSyncPairingUi,
  type SavedTvPartySession
} from "../../lib/party-code";
import { useCastOutput } from "../hooks/useCastOutput";
import { useMixPlayback, type MixTrackFields } from "../hooks/useMixPlayback";
import { useWakeLock } from "../hooks/useWakeLock";
import CassettePlayer from "./CassettePlayer";
import LivepeerSongBridge from "./LivepeerSongBridge";
import { PlaylistArt } from "./MixtapeIcons";
import QrCodeSvg from "./QrCodeSvg";

export type PartyTvTrack = MixTrackFields & {
  songId?: number;
  duration?: string;
  releaseYear?: string;
};

export type PartyTvMix = {
  id: number;
  title: string;
  description: string;
  djPersona: string;
  duration: string;
  slug: string;
  isPublic: boolean;
  creators?: string[];
  tracks: PartyTvTrack[];
};

type PartyTvSyncResponse = {
  commandSeq: number;
  lastCommand: string;
  lastCommandPayload: Record<string, unknown>;
  commands?: PartyQueuedCommand[];
  remoteConnected: boolean;
  pairingOpen?: boolean;
  pairingOpenUntil: number;
  expiresAt: number;
};

type PartyTvDeckProps = {
  mix: PartyTvMix;
  initialTrackIndex?: number;
  backHref?: string;
  onBack?: () => void;
  initialMoments?: MixMoment[];
  onTrackPlaying?: (trackIndex: number) => void;
  onLastTrackEnded?: () => void;
};

function storageKeyForMix(mixId: number) {
  return `mixtape_party_tv:${mixId}`;
}

function formatSeconds(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function PartyTvDeck({
  mix,
  initialTrackIndex = 0,
  backHref,
  onBack,
  initialMoments = [],
  onTrackPlaying,
  onLastTrackEnded
}: PartyTvDeckProps) {
  const containerRef = useRef<HTMLElement>(null);
  const ytElementId = `mt-tv-yt-${mix.id}`;

  const mixPlayback = useMixPlayback({
    tracks: mix.tracks,
    mixId: mix.id,
    mixTitle: mix.title,
    ytElementId,
    initialTrackIndex,
    fallbackToFirstPlayable: true,
    enabled: true,
    onTrackPlaying,
    onLastTrackEnded
  });

  const wakeLock = useWakeLock();
  const userToggledWakeLockRef = useRef(false);
  const [livepeerVideoEl, setLivepeerVideoEl] = useState<HTMLVideoElement | null>(null);
  const castOutput = useCastOutput({
    mediaElement: mixPlayback.livepeerPlaybackId ? livepeerVideoEl : mixPlayback.audioElement
  });

  const [origin, setOrigin] = useState("");
  const [fullscreenSupported, setFullscreenSupported] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [latestMoment, setLatestMoment] = useState<MixMoment | null>(initialMoments[0] ?? null);
  const [momentPulse, setMomentPulse] = useState(false);

  const [partySession, setPartySession] = useState<SavedTvPartySession | null>(null);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingNotice, setPairingNotice] = useState("");
  const [pairingWarning, setPairingWarning] = useState("");
  const [remoteConnected, setRemoteConnected] = useState(false);

  const prevRemoteConnectedRef = useRef(false);
  const lastAppliedSeqRef = useRef<number | null>(null);
  const syncInFlightRef = useRef(false);
  const sessionEpochRef = useRef(0);
  const pairingEpochRef = useRef(0);
  const activeSessionRef = useRef<SavedTvPartySession | null>(null);
  const pairingOpenRef = useRef(false);
  activeSessionRef.current = partySession;
  pairingOpenRef.current = pairingOpen;

  const playbackRef = useRef(mixPlayback);
  playbackRef.current = mixPlayback;

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
    if (typeof document !== "undefined") {
      setFullscreenSupported(Boolean(document.fullscreenEnabled));
    }
  }, []);

  // Load any saved TV party session strictly matching mix.id and reset all state on mix change.
  useEffect(() => {
    sessionEpochRef.current += 1;
    pairingEpochRef.current += 1;
    setPairingOpen(false);
    pairingOpenRef.current = false;
    setPairingBusy(false);
    setPairingNotice("");
    setPairingWarning("");
    setRemoteConnected(false);
    prevRemoteConnectedRef.current = false;
    lastAppliedSeqRef.current = null;
    syncInFlightRef.current = false;

    let nextSession: SavedTvPartySession | null = null;
    if (typeof window !== "undefined") {
      try {
        const key = storageKeyForMix(mix.id);
        const raw = sessionStorage.getItem(key);
        nextSession = parseSavedTvPartySession(raw, mix.id);
        if (raw && !nextSession) {
          sessionStorage.removeItem(key);
        }
      } catch {
        nextSession = null;
      }
    }
    activeSessionRef.current = nextSession;
    setPartySession(nextSession);

    return () => {
      const closingSession = activeSessionRef.current;
      if (closingSession && pairingOpenRef.current) {
        void fetch(`/app/api/party/${encodeURIComponent(closingSession.code)}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "X-Party-Tv-Secret": closingSession.tvSecret
          },
          body: JSON.stringify({ action: "close_pairing" }),
          keepalive: true
        }).catch(() => {});
      }
    };
  }, [mix.id]);

  // Auto-enable Wake Lock once playback starts unless the user manually toggled it off.
  const { supported: wakeSupported, enabled: wakeEnabled, setEnabled: setWakeEnabled } = wakeLock;
  useEffect(() => {
    if (mixPlayback.isPlaying && wakeSupported && !userToggledWakeLockRef.current && !wakeEnabled) {
      setWakeEnabled(true);
    }
  }, [mixPlayback.isPlaying, setWakeEnabled, wakeEnabled, wakeSupported]);

  // Track browser fullscreen state.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el || typeof document === "undefined") return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (typeof el.requestFullscreen === "function") {
        await el.requestFullscreen();
      }
    } catch {
      // Fullscreen may be blocked by device/browser policy.
    }
  }, []);

  const handleToggleWakeLock = useCallback(() => {
    userToggledWakeLockRef.current = true;
    wakeLock.toggle();
  }, [wakeLock]);

  // Keyboard shortcuts for TV / laptop party control.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        tag === "button" ||
        tag === "a" ||
        target?.isContentEditable
      ) {
        return;
      }

      if (event.code === "Space") {
        event.preventDefault();
        playbackRef.current.togglePlay();
      } else if (event.key === "ArrowRight" || event.key === "n" || event.key === "N") {
        event.preventDefault();
        playbackRef.current.skip();
      } else if (event.key === "ArrowLeft" || event.key === "p" || event.key === "P") {
        event.preventDefault();
        playbackRef.current.previous();
      } else if (event.key === "f" || event.key === "F") {
        event.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleFullscreen]);

  // Poll live notes every 15s while visible.
  useEffect(() => {
    let cancelled = false;
    async function pollMoment() {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const response = await fetch("/app/api/timeline?limit=1");
        if (!response.ok) return;
        const data = (await response.json()) as { moments?: MixMoment[] };
        const nextMoment = data.moments?.[0] ?? null;
        if (cancelled || !nextMoment) return;
        setLatestMoment((current) => {
          if ((current?.id ?? null) !== nextMoment.id) {
            setMomentPulse(true);
            window.setTimeout(() => setMomentPulse(false), 900);
          }
          return nextMoment;
        });
      } catch {
        // Ignore transient polling failures in TV mode.
      }
    }

    const interval = window.setInterval(() => void pollMoment(), 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, []);

  const persistSession = useCallback(
    (next: SavedTvPartySession | null) => {
      activeSessionRef.current = next;
      setPartySession(next);
      try {
        if (next) {
          sessionStorage.setItem(storageKeyForMix(mix.id), JSON.stringify(next));
        } else {
          sessionStorage.removeItem(storageKeyForMix(mix.id));
        }
      } catch {
        // Ignore storage errors.
      }
    },
    [mix.id]
  );

  const closePairing = useCallback(async () => {
    const current = activeSessionRef.current;
    if (!current || current.expiresAt <= Date.now()) {
      pairingEpochRef.current += 1;
      pairingOpenRef.current = false;
      setPairingOpen(false);
      setPairingWarning("");
      if (current && current.expiresAt <= Date.now()) {
        persistSession(null);
        setRemoteConnected(false);
        prevRemoteConnectedRef.current = false;
      }
      return;
    }

    const epoch = sessionEpochRef.current;
    const pairingEpoch = ++pairingEpochRef.current;
    setPairingBusy(true);
    setPairingNotice("");
    setPairingWarning("");
    try {
      const outcome = await requestClosePartyPairing(current);
      if (sessionEpochRef.current !== epoch || pairingEpochRef.current !== pairingEpoch) return;
      if (outcome.clearSession) {
        persistSession(null);
        setRemoteConnected(false);
        prevRemoteConnectedRef.current = false;
      } else if (outcome.kind === "closed") {
        persistSession(outcome.nextSession);
      }
      pairingOpenRef.current = outcome.keepPairingOpen;
      setPairingOpen(outcome.keepPairingOpen);
      setPairingWarning(outcome.warning);
    } finally {
      if (sessionEpochRef.current === epoch && pairingEpochRef.current === pairingEpoch) {
        setPairingBusy(false);
      }
    }
  }, [persistSession]);

  const openOrCreatePairing = useCallback(async () => {
    if (pairingOpenRef.current) {
      await closePairing();
      return;
    }

    const epoch = sessionEpochRef.current;
    const pairingEpoch = ++pairingEpochRef.current;
    setPairingBusy(true);
    setPairingNotice("");
    setPairingWarning("");
    try {
      const existing = activeSessionRef.current;
      if (existing && existing.mixId === mix.id && existing.expiresAt > Date.now()) {
        const res = await fetch(`/app/api/party/${encodeURIComponent(existing.code)}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "X-Party-Tv-Secret": existing.tvSecret
          },
          body: JSON.stringify({ action: "reopen_pairing" })
        });
        if (sessionEpochRef.current !== epoch || pairingEpochRef.current !== pairingEpoch) return;
        if (res.ok) {
          const data = (await res.json()) as { pairingOpenUntil?: number };
          persistSession({
            ...existing,
            pairingOpenUntil: data.pairingOpenUntil ?? Date.now() + 5 * 60 * 1000
          });
          pairingOpenRef.current = true;
          setPairingOpen(true);
          return;
        }
        if (res.status === 404 || res.status === 401) {
          persistSession(null);
        }
      }

      const createRes = await fetch("/app/api/party", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mixId: mix.id })
      });
      const created = (await createRes.json().catch(() => ({}))) as Partial<SavedTvPartySession> & {
        error?: string;
      };
      if (sessionEpochRef.current !== epoch || pairingEpochRef.current !== pairingEpoch) return;
      if (!createRes.ok || !created.code || !created.tvSecret || !created.expiresAt) {
        setPairingNotice(created.error || "Could not start phone pairing right now.");
        return;
      }
      lastAppliedSeqRef.current = 0;
      persistSession({
        mixId: mix.id,
        code: created.code,
        formattedCode: created.formattedCode || created.code,
        tvSecret: created.tvSecret,
        pairingOpenUntil: created.pairingOpenUntil ?? Date.now() + 5 * 60 * 1000,
        expiresAt: created.expiresAt
      });
      pairingOpenRef.current = true;
      setPairingOpen(true);
    } catch {
      if (sessionEpochRef.current === epoch && pairingEpochRef.current === pairingEpoch) {
        setPairingNotice("Network error while creating a TV pairing code.");
      }
    } finally {
      if (sessionEpochRef.current === epoch && pairingEpochRef.current === pairingEpoch) {
        setPairingBusy(false);
      }
    }
  }, [closePairing, mix.id, persistSession]);

  const disconnectRemotes = useCallback(async () => {
    const current = activeSessionRef.current;
    if (!current) return;
    const epoch = sessionEpochRef.current;
    const pairingEpoch = ++pairingEpochRef.current;
    setPairingBusy(true);
    setPairingNotice("");
    setPairingWarning("");
    try {
      const res = await fetch(`/app/api/party/${encodeURIComponent(current.code)}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Party-Tv-Secret": current.tvSecret
        },
        body: JSON.stringify({ action: "revoke_remotes" })
      });
      const data = (await res.json().catch(() => ({}))) as {
        pairingOpenUntil?: number;
        error?: string;
      };
      if (sessionEpochRef.current !== epoch || pairingEpochRef.current !== pairingEpoch) return;
      if (!res.ok) {
        if (res.status === 404 || res.status === 401) {
          persistSession(null);
          setRemoteConnected(false);
          prevRemoteConnectedRef.current = false;
          pairingOpenRef.current = false;
          setPairingOpen(false);
        } else {
          setPairingNotice(data.error || "Could not disconnect remotes.");
        }
        return;
      }
      setRemoteConnected(false);
      prevRemoteConnectedRef.current = false;
      pairingOpenRef.current = false;
      setPairingOpen(false);
      setPairingWarning("");
      persistSession({
        ...current,
        pairingOpenUntil: data.pairingOpenUntil ?? 0
      });
      setPairingNotice("Disconnected paired remotes.");
    } catch {
      if (sessionEpochRef.current === epoch && pairingEpochRef.current === pairingEpoch) {
        setPairingNotice("Could not reach server to disconnect remotes.");
      }
    } finally {
      if (sessionEpochRef.current === epoch && pairingEpochRef.current === pairingEpoch) {
        setPairingBusy(false);
      }
    }
  }, [persistSession]);

  const sendTvSync = useCallback(async () => {
    const current = activeSessionRef.current;
    if (!current || current.mixId !== mix.id || syncInFlightRef.current) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const epoch = sessionEpochRef.current;
    const pairingEpoch = pairingEpochRef.current;
    syncInFlightRef.current = true;
    try {
      const p = playbackRef.current;
      const response = await fetch(
        `/app/api/party/${encodeURIComponent(current.code)}/tv-sync`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Party-Tv-Secret": current.tvSecret
          },
          body: JSON.stringify({
            mixId: mix.id,
            afterSeq: lastAppliedSeqRef.current ?? undefined,
            trackIndex: Math.max(0, p.currentTrackIndex),
            isPlaying: p.isPlaying,
            positionSeconds: Math.max(0, p.currentTime),
            durationSeconds: Math.max(0, p.duration),
            sourceKind: p.currentSourceKind ?? ""
          })
        }
      );
      if (sessionEpochRef.current !== epoch) return;
      if (response.status === 404 || response.status === 401) {
        persistSession(null);
        setRemoteConnected(false);
        prevRemoteConnectedRef.current = false;
        pairingOpenRef.current = false;
        setPairingOpen(false);
        setPairingWarning("");
        setPairingNotice("");
        return;
      }
      if (!response.ok) return;
      const data = (await response.json()) as PartyTvSyncResponse;
      if (sessionEpochRef.current !== epoch) return;

      if (lastAppliedSeqRef.current === null) {
        lastAppliedSeqRef.current = data.commandSeq;
      } else {
        lastAppliedSeqRef.current = applyPartyRemoteCommands(
          data.commands,
          lastAppliedSeqRef.current,
          playbackRef.current
        );
      }

      const wasConnected = prevRemoteConnectedRef.current;
      prevRemoteConnectedRef.current = data.remoteConnected;
      setRemoteConnected(data.remoteConnected);

      if (pairingEpochRef.current === pairingEpoch) {
        if (current.pairingOpenUntil !== data.pairingOpenUntil) {
          persistSession({ ...current, pairingOpenUntil: data.pairingOpenUntil });
        }
        const uiUpdate = resolveTvSyncPairingUi({
          pairingOpen: pairingOpenRef.current,
          wasRemoteConnected: wasConnected,
          remoteConnected: data.remoteConnected,
          pairingOpenUntil: data.pairingOpenUntil,
          serverPairingOpen: data.pairingOpen
        });
        if (uiUpdate.shouldClosePairing) {
          pairingOpenRef.current = false;
          setPairingOpen(false);
          setPairingWarning("");
          setPairingNotice(uiUpdate.notice);
        } else if (uiUpdate.notice) {
          setPairingNotice(uiUpdate.notice);
        }
      }
    } catch {
      // Ignore transient network errors.
    } finally {
      if (sessionEpochRef.current === epoch) {
        syncInFlightRef.current = false;
      }
    }
  }, [mix.id, persistSession]);

  const activeSessionCode = partySession?.code ?? "";
  const activeSessionSecret = partySession?.tvSecret ?? "";

  useEffect(() => {
    if (!activeSessionCode || !activeSessionSecret) return;
    void sendTvSync();
    const interval = window.setInterval(() => void sendTvSync(), 2000);
    return () => window.clearInterval(interval);
  }, [activeSessionCode, activeSessionSecret, sendTvSync]);

  // Immediately push state when track or play status changes.
  useEffect(() => {
    if (!activeSessionCode || !activeSessionSecret) return;
    void sendTvSync();
  }, [activeSessionCode, activeSessionSecret, mixPlayback.currentTrackIndex, mixPlayback.isPlaying, sendTvSync]);

  const activeTrack: PartyTvTrack | null =
    mix.tracks[mixPlayback.currentTrackIndex] ??
    (mixPlayback.nowPlaying as PartyTvTrack | null) ??
    mix.tracks[0] ??
    null;
  const upcomingTracks = useMemo(() => {
    return mixPlayback.playableQueue
      .slice(mixPlayback.queuePosition + 1, mixPlayback.queuePosition + 6)
      .map((item) => ({
        track: item.track,
        trackIndex: item.trackIndex
      }));
  }, [mixPlayback.playableQueue, mixPlayback.queuePosition]);

  const guestShareUrl = useMemo(() => {
    const path = mix.slug && mix.isPublic ? `/app/m/${mix.slug}` : `/app?mix=${mix.id}`;
    return origin ? `${origin}${path}` : path;
  }, [mix.id, mix.isPublic, mix.slug, origin]);

  const pairingUrl = useMemo(() => {
    if (!partySession) return "";
    return resolvePartyPairingUrl(partySession.code, origin);
  }, [origin, partySession]);

  const isAutoplayBlocked = Boolean(
    mixPlayback.error?.message && mixPlayback.error.message.toLowerCase().includes("blocked")
  );
  const showPinataStage = mixPlayback.currentSourceKind === "pinata";
  const progressPct =
    mixPlayback.duration > 0
      ? Math.min(100, (mixPlayback.currentTime / mixPlayback.duration) * 100)
      : 0;

  return (
    <main className="broadcast-shell party-tv-shell" ref={containerRef}>
      <section className="broadcast-deck party-tv-deck">
        <div className="broadcast-nav party-tv-topbar">
          <div className="party-tv-topbar-left">
            {onBack ? (
              <button className="secondary-button" onClick={onBack} type="button">
                ← Back
              </button>
            ) : backHref ? (
              <Link className="secondary-button" href={backHref}>
                ← Back
              </Link>
            ) : (
              <Link className="secondary-button" href="/">
                ← Mixtape
              </Link>
            )}
            <span className="party-tv-badge">
              {mixPlayback.canPlay
                ? `Track ${Math.min(mixPlayback.queuePosition + 1, mixPlayback.playableQueue.length)} of ${mixPlayback.playableQueue.length}`
                : "No playable tracks"}
            </span>
            {remoteConnected ? (
              <span className="party-tv-badge party-tv-badge-live">Remote connected</span>
            ) : null}
          </div>

          <div className="party-tv-topbar-actions">
            <button
              aria-pressed={pairingOpen}
              className={pairingOpen ? "secondary-button mt-wake-btn-active" : "secondary-button"}
              disabled={pairingBusy}
              onClick={() => void openOrCreatePairing()}
              type="button"
            >
              {pairingBusy
                ? pairingOpen
                  ? "Closing…"
                  : "Preparing…"
                : pairingOpen
                  ? "Hide Pairing QR"
                  : "Pair Phone Remote"}
            </button>
            {castOutput.canCastDirectMedia ? (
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
                className={
                  wakeLock.enabled ? "secondary-button mt-wake-btn mt-wake-btn-active" : "secondary-button mt-wake-btn"
                }
                onClick={handleToggleWakeLock}
                type="button"
              >
                {wakeLock.enabled ? "Screen on" : "Keep screen on"}
              </button>
            ) : null}
            {fullscreenSupported ? (
              <button
                className="secondary-button"
                onClick={() => void toggleFullscreen()}
                type="button"
              >
                {isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
              </button>
            ) : null}
          </div>
        </div>

        <div className="broadcast-stage party-tv-stage">
          <div className="broadcast-stage-backdrop" aria-hidden="true" />
          <div className="broadcast-stage-overlay" />

          <div className="broadcast-player-frame party-tv-player-frame">
            {mixPlayback.hasYoutubeTrack ? (
              <div
                className="mix-player-embed broadcast-embed party-tv-video"
                style={{ display: mixPlayback.showYoutubeEmbed ? "block" : "none" }}
              >
                <div className="yt-player-shell" id={ytElementId} />
              </div>
            ) : null}

            {mixPlayback.iframeUrl ? (
              <div className="mix-player-embed broadcast-embed">
                <iframe
                  allow="autoplay; encrypted-media; fullscreen"
                  className="mix-iframe-embed"
                  ref={mixPlayback.iframeRef}
                  src={mixPlayback.iframeUrl}
                  title={`${activeTrack?.title ?? mix.title} embed`}
                />
              </div>
            ) : null}

            {mixPlayback.livepeerPlaybackId ? (
              <div className="mix-player-embed broadcast-embed">
                <LivepeerSongBridge
                  isPlaying={mixPlayback.isPlaying}
                  onMediaElement={setLivepeerVideoEl}
                  onPlayingChange={mixPlayback.setIsPlaying}
                  playbackId={mixPlayback.livepeerPlaybackId}
                  showControls
                />
              </div>
            ) : null}

            {showPinataStage ? (
              <div className="party-tv-audio-stage">
                <div className="party-tv-audio-art" aria-hidden="true">
                  <PlaylistArt id={mix.id} title={activeTrack?.title ?? mix.title} />
                </div>
                <div className="party-tv-audio-deck">
                  <CassettePlayer
                    artist={activeTrack?.artist ?? mix.djPersona}
                    canNext={mixPlayback.canNext}
                    canPlay={mixPlayback.playerReady}
                    canPrevious={mixPlayback.canPrevious}
                    isPlaying={mixPlayback.isPlaying}
                    onNext={mixPlayback.skip}
                    onPrevious={mixPlayback.previous}
                    onToggle={mixPlayback.togglePlay}
                    title={activeTrack?.title ?? mix.title}
                    trackCount={mixPlayback.playableQueue.length}
                    trackIndex={mixPlayback.queuePosition}
                  />
                </div>
              </div>
            ) : null}

            {!mixPlayback.canPlay ? (
              <div className="broadcast-fallback-art">
                <span className="eyebrow">No in-app playback sources</span>
                <h2>{mix.title}</h2>
                <p>{mix.description}</p>
              </div>
            ) : null}

            {isAutoplayBlocked ? (
              <div className="party-tv-autoplay-overlay" role="alert">
                <p>Browser paused autoplay for this TV session.</p>
                <button
                  autoFocus
                  className="party-tv-autoplay-btn"
                  onClick={mixPlayback.play}
                  type="button"
                >
                  ▶ Click / Press Enter to start TV audio
                </button>
              </div>
            ) : mixPlayback.error ? (
              <div className="yt-player-error party-tv-error" role="alert">
                <strong>{mixPlayback.error.title}</strong> — {mixPlayback.error.artist}
                <p>{mixPlayback.error.message}</p>
                {mixPlayback.error.url ? (
                  <a href={mixPlayback.error.url} rel="noopener noreferrer" target="_blank">
                    Open listening link ↗
                  </a>
                ) : null}
                {mixPlayback.canNext ? (
                  <button className="secondary-button" onClick={mixPlayback.skip} type="button">
                    Skip track
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="broadcast-now-playing party-tv-now-playing">
            <span className="eyebrow">Now playing</span>
            <h1>{activeTrack?.title ?? mix.title}</h1>
            <p>{activeTrack ? activeTrack.artist : mix.djPersona}</p>
            {mixPlayback.duration > 0 ? (
              <div className="party-tv-progress">
                <div className="party-tv-progress-bar" style={{ width: `${progressPct}%` }} />
                <span>
                  {formatSeconds(mixPlayback.currentTime)} / {formatSeconds(mixPlayback.duration)}
                </span>
              </div>
            ) : null}
            <div className="broadcast-meta-row">
              {activeTrack?.duration ? <span>{activeTrack.duration}</span> : null}
              {mix.duration ? <span>Mix {mix.duration}</span> : null}
              <span>{mix.tracks.length} tracks</span>
              <span className="party-tv-shortcuts">Space Play · ←/→ Skip · F Fullscreen</span>
            </div>
          </div>
        </div>

        <aside className="broadcast-rail party-tv-rail">
          <div className="broadcast-rail-block">
            <p className="eyebrow">Mix title</p>
            <h2>{mix.title}</h2>
            <p className="broadcast-description">{mix.description}</p>
            {castOutput.statusMessage ? (
              <p className="party-tv-status-line" role="status">
                {castOutput.statusMessage}
              </p>
            ) : null}
            {pairingNotice ? (
              <p className="party-tv-status-line" role="status">
                {pairingNotice}
              </p>
            ) : null}
          </div>

          <div className="broadcast-rail-block broadcast-qr-block party-tv-qr-card">
            {pairingOpen && partySession ? (
              <>
                <p className="eyebrow">Pair your phone remote</p>
                <div className="party-tv-code" aria-label={`Pairing code ${partySession.formattedCode}`}>
                  {partySession.formattedCode}
                </div>
                <QrCodeSvg
                  className="broadcast-qr party-tv-qr"
                  label={`QR code to pair phone remote for ${mix.title}`}
                  value={pairingUrl}
                />
                <small>
                  Scan with your phone camera, or go to{" "}
                  <strong>{origin ? `${origin.replace(/^https?:\/\//, "")}/app/party` : "/app/party"}</strong>{" "}
                  and enter the code above.
                </small>
                {pairingWarning ? (
                  <p className="party-tv-status-line party-tv-status-warning" role="alert">
                    {pairingWarning}
                  </p>
                ) : null}
                <div className="party-tv-qr-actions">
                  <button
                    className="secondary-button"
                    disabled={pairingBusy}
                    onClick={() => void closePairing()}
                    type="button"
                  >
                    {pairingBusy ? "Closing…" : "Show guest QR"}
                  </button>
                  {remoteConnected ? (
                    <button
                      className="secondary-button"
                      disabled={pairingBusy}
                      onClick={() => void disconnectRemotes()}
                      type="button"
                    >
                      Disconnect remotes
                    </button>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <p className="eyebrow">Open this mix</p>
                <QrCodeSvg
                  className="broadcast-qr party-tv-qr"
                  label={`QR code for ${mix.title}`}
                  value={guestShareUrl}
                />
                <small>{guestShareUrl.replace(/^https?:\/\//, "")}</small>
                {remoteConnected && partySession ? (
                  <button
                    className="secondary-button"
                    disabled={pairingBusy}
                    onClick={() => void disconnectRemotes()}
                    type="button"
                  >
                    Disconnect remotes
                  </button>
                ) : null}
              </>
            )}
          </div>

          <div className="broadcast-rail-block">
            <p className="eyebrow">Deck controls</p>
            <CassettePlayer
              artist={activeTrack?.artist ?? mix.djPersona}
              canNext={mixPlayback.canNext}
              canPlay={mixPlayback.canPlay}
              canPrevious={mixPlayback.canPrevious}
              isPlaying={mixPlayback.isPlaying}
              onNext={mixPlayback.skip}
              onPrevious={mixPlayback.previous}
              onToggle={mixPlayback.togglePlay}
              size="mini"
              title={activeTrack?.title ?? mix.title}
              trackCount={mixPlayback.playableQueue.length}
              trackIndex={mixPlayback.queuePosition}
            />
          </div>

          <div className="broadcast-rail-block">
            <p className="eyebrow">Up next</p>
            <div className="broadcast-queue">
              {upcomingTracks.length > 0 ? (
                upcomingTracks.map(({ track, trackIndex }) => (
                  <button
                    className="broadcast-queue-item party-tv-queue-btn"
                    key={`${track.artist}-${track.title}-${trackIndex}`}
                    onClick={() => mixPlayback.playTrack(trackIndex)}
                    type="button"
                  >
                    <span>{String(trackIndex + 1).padStart(2, "0")}</span>
                    <div>
                      <strong>{track.title}</strong>
                      <small>{track.artist}</small>
                    </div>
                  </button>
                ))
              ) : (
                <p className="muted">No more queued tracks yet.</p>
              )}
            </div>
          </div>

          <div
            className={
              momentPulse
                ? "broadcast-rail-block broadcast-module-slot broadcast-module-slot-pulse"
                : "broadcast-rail-block broadcast-module-slot"
            }
          >
            <p className="eyebrow">Live note</p>
            {latestMoment ? (
              <div>
                <strong>{latestMoment.title}</strong>
                <p>{latestMoment.body}</p>
                <small>
                  {latestMoment.kind}
                  {latestMoment.createdAt
                    ? ` · ${new Date(`${latestMoment.createdAt}Z`).toLocaleTimeString([], {
                        hour: "numeric",
                        minute: "2-digit"
                      })}`
                    : ""}
                </small>
              </div>
            ) : (
              <div>
                <strong>No live notes yet</strong>
                <p>Add a timeline note and it will appear here on the TV deck.</p>
              </div>
            )}
          </div>
        </aside>
      </section>
    </main>
  );
}

"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatPartyCode, normalizePartyCode, type PartyPublicState } from "../../lib/party-code";
import type { SongPlaybackFields } from "../../lib/song-playback";
import { isTrackHiddenFromPublicPlayback } from "../../lib/track-playback-policy";
import { useWakeLock } from "../hooks/useWakeLock";
import { MixtapeMark, PlaylistArt } from "./MixtapeIcons";

type RemoteTrack = SongPlaybackFields & {
  songId?: number;
  title: string;
  artist: string;
  duration?: string;
};

type RemoteMix = {
  id: number;
  title: string;
  slug: string;
  djPersona: string;
  tracks: RemoteTrack[];
};

type Props = {
  code: string;
};

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function tokenStorageKey(code: string) {
  return `mixtape_party_token:${code}`;
}

export default function PartyRemoteClient({ code }: Props) {
  const normalized = normalizePartyCode(code);
  const formatted = formatPartyCode(normalized) || code.toUpperCase();
  const wakeLock = useWakeLock();

  const [token, setToken] = useState<string>("");
  const [initialized, setInitialized] = useState(false);
  const [autoClaimPending, setAutoClaimPending] = useState(false);
  const autoClaimAttemptedRef = useRef(false);
  const [mix, setMix] = useState<RemoteMix | null>(null);
  const [state, setState] = useState<PartyPublicState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [commandBusy, setCommandBusy] = useState(false);
  const [statusNotice, setStatusNotice] = useState("");

  // Detect QR #pair fragment, scrub hash immediately, and restore any existing remote token.
  useEffect(() => {
    if (typeof window === "undefined" || !normalized) {
      setInitialized(true);
      return;
    }

    const rawHash = window.location.hash;
    const isPairQr =
      rawHash === "#pair" || (rawHash.startsWith("#") && new URLSearchParams(rawHash.slice(1)).has("pair"));
    if (rawHash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }

    let foundToken = "";
    try {
      foundToken = sessionStorage.getItem(tokenStorageKey(normalized)) ?? "";
    } catch {
      foundToken = "";
    }

    setToken(foundToken);
    if (!foundToken && isPairQr) {
      setAutoClaimPending(true);
    }
    setInitialized(true);
  }, [normalized]);

  const fetchState = useCallback(
    async (activeToken: string) => {
      if (!normalized || !activeToken) return;
      try {
        const res = await fetch(`/app/api/party/${encodeURIComponent(normalized)}`, {
          headers: { "X-Party-Token": activeToken },
          cache: "no-store"
        });
        if (res.status === 401) {
          try {
            sessionStorage.removeItem(tokenStorageKey(normalized));
          } catch {
            // ignore
          }
          setToken("");
          setMix(null);
          setState(null);
          setError("This phone was disconnected from the TV. Scan the TV QR code or enter the code again.");
          return;
        }
        if (res.status === 404) {
          setError("TV session not found or expired.");
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as { mix: RemoteMix; state: PartyPublicState };
        setMix(data.mix);
        setState(data.state);
        setError("");
      } catch {
        // Keep last state during transient hiccups.
      }
    },
    [normalized]
  );

  // Poll TV state every 2.5s while visible.
  useEffect(() => {
    if (!initialized || !token || !normalized) return;
    setLoading(true);
    void fetchState(token).finally(() => setLoading(false));
    const interval = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void fetchState(token);
    }, 2500);
    return () => window.clearInterval(interval);
  }, [fetchState, initialized, normalized, token]);

  const claimPairing = useCallback(async () => {
    if (!normalized) {
      setError("Invalid TV pairing code.");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/app/api/party/${encodeURIComponent(normalized)}/claim`, {
        method: "POST"
      });
      const data = (await res.json().catch(() => ({}))) as {
        remoteToken?: string;
        mix?: RemoteMix;
        state?: PartyPublicState;
        error?: string;
      };
      if (!res.ok || !data.remoteToken) {
        setError(data.error || "Could not pair with this TV.");
        return;
      }
      try {
        sessionStorage.setItem(tokenStorageKey(normalized), data.remoteToken);
      } catch {
        // ignore
      }
      setToken(data.remoteToken);
      if (data.mix) setMix(data.mix);
      if (data.state) setState(data.state);
    } catch {
      setError("Network error while pairing. Try again.");
    } finally {
      setLoading(false);
    }
  }, [normalized]);

  useEffect(() => {
    if (!initialized || !autoClaimPending || token || autoClaimAttemptedRef.current) return;
    autoClaimAttemptedRef.current = true;
    setAutoClaimPending(false);
    void claimPairing();
  }, [autoClaimPending, claimPairing, initialized, token]);

  const sendCommand = useCallback(
    async (
      command: "play" | "pause" | "toggle" | "next" | "previous" | "select_track" | "seek",
      extra?: { trackIndex?: number; positionSeconds?: number }
    ) => {
      if (!normalized || !token) return;
      setCommandBusy(true);
      setStatusNotice("");
      try {
        const res = await fetch(`/app/api/party/${encodeURIComponent(normalized)}/command`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Party-Token": token
          },
          body: JSON.stringify({ command, ...extra })
        });
        const data = (await res.json().catch(() => ({}))) as {
          state?: PartyPublicState;
          error?: string;
        };
        if (res.status === 401) {
          try {
            sessionStorage.removeItem(tokenStorageKey(normalized));
          } catch {
            // ignore
          }
          setToken("");
          setError(data.error || "This phone is no longer paired with the TV.");
          return;
        }
        if (!res.ok) {
          setStatusNotice(data.error || "Command failed.");
          return;
        }
        if (data.state) setState(data.state);
      } catch {
        setStatusNotice("Could not reach the TV right now.");
      } finally {
        setCommandBusy(false);
      }
    },
    [normalized, token]
  );

  const disconnect = useCallback(() => {
    if (normalized) {
      try {
        sessionStorage.removeItem(tokenStorageKey(normalized));
      } catch {
        // ignore
      }
    }
    setToken("");
    setMix(null);
    setState(null);
    setStatusNotice("Disconnected from this phone.");
  }, [normalized]);

  if (!normalized) {
    return (
      <main id="mixtape-ui" className="mixtape-ui party-remote-shell">
        <div className="party-remote-card">
          <header className="party-remote-header">
            <Link className="mt-brand" href="/">
              <MixtapeMark small />
              <span>MIXTAPE</span>
            </Link>
          </header>
          <h1>Invalid TV code</h1>
          <p className="party-remote-muted">Check the 6-character code displayed on the TV screen.</p>
          <Link className="mt-primary" href="/party">
            Enter another code
          </Link>
        </div>
      </main>
    );
  }

  if (!initialized) {
    return (
      <main id="mixtape-ui" className="mixtape-ui party-remote-shell">
        <div className="party-remote-card">
          <p className="party-remote-muted" role="status">
            Loading TV remote…
          </p>
        </div>
      </main>
    );
  }

  if (!token) {
    return (
      <main id="mixtape-ui" className="mixtape-ui party-remote-shell">
        <div className="party-remote-card">
          <header className="party-remote-header">
            <Link className="mt-brand" href="/">
              <MixtapeMark small />
              <span>MIXTAPE</span>
            </Link>
          </header>
          <p className="mt-kicker">TV REMOTE</p>
          <h1>Pair with TV</h1>
          <div className="party-remote-code">{formatted}</div>
          <p className="party-remote-muted">
            Tap Connect to control playback and pick tracks from your phone.
          </p>
          {error ? (
            <p className="mt-error" role="alert">
              {error}
            </p>
          ) : null}
          <button
            className="mt-primary party-remote-connect-btn"
            disabled={loading}
            onClick={() => void claimPairing()}
            type="button"
          >
            {loading ? "Connecting…" : "Connect to TV"}
          </button>
          <Link className="party-remote-back-link" href="/party">
            Use a different code
          </Link>
        </div>
      </main>
    );
  }

  const activeIndex = state?.trackIndex ?? 0;
  const activeTrack = mix?.tracks[activeIndex] ?? mix?.tracks[0] ?? null;
  const progressPct =
    state && state.durationSeconds > 0
      ? Math.min(100, (state.positionSeconds / state.durationSeconds) * 100)
      : 0;
  const statusLabel = !state
    ? "Connecting…"
    : state.tvOnline
      ? state.isPlaying
        ? "TV Online · Playing"
        : "TV Online · Paused"
      : "TV Offline";

  return (
    <main id="mixtape-ui" className="mixtape-ui party-remote-shell">
      <div className="party-remote-app">
        <header className="party-remote-header">
          <Link className="mt-brand" href="/">
            <MixtapeMark small />
            <span>REMOTE</span>
          </Link>
          <span
            className={
              state?.tvOnline
                ? "party-remote-pill party-remote-pill-online"
                : "party-remote-pill"
            }
          >
            {statusLabel}
          </span>
        </header>

        <section className="party-remote-now">
          <div className="party-remote-art">
            <PlaylistArt id={mix?.id ?? 0} title={activeTrack?.title ?? mix?.title ?? "Mixtape"} />
          </div>
          <div className="party-remote-meta">
            <p className="mt-kicker">
              {formatted} · {mix?.title ?? "Mixtape"}
            </p>
            <h1>{activeTrack?.title ?? "Loading track…"}</h1>
            <p className="party-remote-artist">{activeTrack?.artist ?? mix?.djPersona ?? ""}</p>
            {state && state.durationSeconds > 0 ? (
              <div className="party-remote-progress">
                <div className="party-remote-progress-bar" style={{ width: `${progressPct}%` }} />
                <span>
                  {formatTime(state.positionSeconds)} / {formatTime(state.durationSeconds)}
                </span>
              </div>
            ) : null}
          </div>
        </section>

        <section className="party-remote-transport" aria-label="TV playback controls">
          <button
            aria-label="Previous track"
            className="party-remote-btn"
            disabled={commandBusy}
            onClick={() => void sendCommand("previous")}
            type="button"
          >
            ⏮
          </button>
          <button
            aria-label={state?.isPlaying ? "Pause TV" : "Play on TV"}
            className="party-remote-btn party-remote-btn-primary"
            disabled={commandBusy}
            onClick={() => void sendCommand("toggle")}
            type="button"
          >
            {state?.isPlaying ? "⏸ Pause" : "▶ Play"}
          </button>
          <button
            aria-label="Next track"
            className="party-remote-btn"
            disabled={commandBusy}
            onClick={() => void sendCommand("next")}
            type="button"
          >
            ⏭
          </button>
        </section>

        <div className="party-remote-utility">
          {wakeLock.supported ? (
            <button
              aria-pressed={wakeLock.enabled}
              className={wakeLock.enabled ? "party-remote-chip mt-wake-btn-active" : "party-remote-chip"}
              onClick={wakeLock.toggle}
              type="button"
            >
              {wakeLock.enabled ? "Screen awake" : "Keep awake"}
            </button>
          ) : null}
          <button className="party-remote-chip" onClick={disconnect} type="button">
            Disconnect
          </button>
        </div>

        {error ? (
          <p className="mt-error" role="alert">
            {error}
          </p>
        ) : null}
        {statusNotice ? (
          <p className="mt-note" role="status">
            {statusNotice}
          </p>
        ) : null}

        <section className="party-remote-queue">
          <div className="mt-section-heading">
            <h2>TRACKLIST</h2>
            <span>
              {(mix?.tracks ?? []).filter((track) => !isTrackHiddenFromPublicPlayback(track)).length} tracks
            </span>
          </div>
          <ol className="party-remote-tracklist">
            {(mix?.tracks ?? []).map((track, index) => {
              if (isTrackHiddenFromPublicPlayback(track)) return null;
              const isCurrent = index === activeIndex;
              return (
                <li
                  className={isCurrent ? "party-remote-track party-remote-track-active" : "party-remote-track"}
                  key={`${track.songId ?? index}-${index}`}
                >
                  <button
                    disabled={commandBusy}
                    onClick={() => void sendCommand("select_track", { trackIndex: index })}
                    type="button"
                  >
                    <span className="party-remote-track-num">
                      {isCurrent && state?.isPlaying ? "♪" : String(index + 1).padStart(2, "0")}
                    </span>
                    <span className="party-remote-track-copy">
                      <strong>{track.title}</strong>
                      <small>{track.artist}</small>
                    </span>
                    <span className="party-remote-track-dur">{track.duration || ""}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      </div>
    </main>
  );
}

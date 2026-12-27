"use client";

import { useCallback, useEffect, useState } from "react";

type WebKitPlaybackTargetAvailabilityEvent = Event & {
  availability?: "available" | "not-available";
};

type WebKitMediaElement = HTMLMediaElement & {
  webkitShowPlaybackTargetPicker?: () => void;
};

export type UseCastOutputOptions = {
  mediaElement: HTMLMediaElement | null;
};

export type CastOutputControls = {
  canAirPlay: boolean;
  airPlayAvailable: boolean;
  canRemotePlayback: boolean;
  remoteAvailable: boolean;
  remoteState: RemotePlaybackState | "unsupported";
  canCastDirectMedia: boolean;
  castLabel: string;
  promptCast: () => Promise<void>;
  statusMessage: string;
};

export function useCastOutput({ mediaElement }: UseCastOutputOptions): CastOutputControls {
  const [canAirPlay, setCanAirPlay] = useState(false);
  const [airPlayAvailable, setAirPlayAvailable] = useState(false);
  const [canRemotePlayback, setCanRemotePlayback] = useState(false);
  const [remoteAvailable, setRemoteAvailable] = useState(false);
  const [remoteState, setRemoteState] = useState<RemotePlaybackState | "unsupported">("unsupported");
  const [statusMessage, setStatusMessage] = useState("");

  useEffect(() => {
    setStatusMessage("");
    if (!mediaElement) {
      setCanAirPlay(false);
      setAirPlayAvailable(false);
      setCanRemotePlayback(false);
      setRemoteAvailable(false);
      setRemoteState("unsupported");
      return;
    }

    const wkEl = mediaElement as WebKitMediaElement;
    const supportsAirPlay = typeof wkEl.webkitShowPlaybackTargetPicker === "function";
    setCanAirPlay(supportsAirPlay);
    setAirPlayAvailable(supportsAirPlay);

    mediaElement.setAttribute("x-webkit-airplay", "allow");
    if ("disableRemotePlayback" in mediaElement) {
      mediaElement.disableRemotePlayback = false;
    }

    const onAirPlayAvailability = (event: Event) => {
      const avail = (event as WebKitPlaybackTargetAvailabilityEvent).availability;
      setAirPlayAvailable(avail === "available");
    };

    if (supportsAirPlay) {
      mediaElement.addEventListener("webkitplaybacktargetavailabilitychanged", onAirPlayAvailability);
    }

    const remote = "remote" in mediaElement ? mediaElement.remote : undefined;
    const supportsRemote = Boolean(remote && typeof remote.prompt === "function");
    setCanRemotePlayback(supportsRemote);
    setRemoteState(supportsRemote && remote ? remote.state : "unsupported");

    let watchId: number | null = null;
    let cancelled = false;

    const onConnecting = () => setRemoteState("connecting");
    const onConnect = () => {
      setRemoteState("connected");
      setStatusMessage("Connected to cast device.");
    };
    const onDisconnect = () => {
      setRemoteState("disconnected");
      setStatusMessage("Disconnected from cast device.");
    };

    if (supportsRemote && remote) {
      remote.addEventListener("connecting", onConnecting);
      remote.addEventListener("connect", onConnect);
      remote.addEventListener("disconnect", onDisconnect);

      if (typeof remote.watchAvailability === "function") {
        void remote
          .watchAvailability((availability) => {
            if (!cancelled) setRemoteAvailable(availability);
          })
          .then((id) => {
            if (cancelled) {
              void remote.cancelWatchAvailability?.(id).catch(() => {});
            } else {
              watchId = id;
            }
          })
          .catch(() => {
            // Some browsers (e.g. Safari/desktop Chrome without active discovery) reject watchAvailability
            // with NotSupportedError; keep prompt() usable on click.
            if (!cancelled) setRemoteAvailable(true);
          });
      } else {
        setRemoteAvailable(true);
      }
    } else {
      setRemoteAvailable(false);
    }

    return () => {
      cancelled = true;
      if (supportsAirPlay) {
        mediaElement.removeEventListener(
          "webkitplaybacktargetavailabilitychanged",
          onAirPlayAvailability
        );
      }
      if (supportsRemote && remote) {
        remote.removeEventListener("connecting", onConnecting);
        remote.removeEventListener("connect", onConnect);
        remote.removeEventListener("disconnect", onDisconnect);
        if (watchId !== null) {
          void remote.cancelWatchAvailability?.(watchId).catch(() => {});
        }
      }
    };
  }, [mediaElement]);

  const canCastDirectMedia = (canAirPlay && airPlayAvailable) || canRemotePlayback;

  const castLabel =
    remoteState === "connected"
      ? "Casting"
      : canAirPlay && airPlayAvailable
        ? "AirPlay"
        : "Cast";

  const promptCast = useCallback(async () => {
    if (!mediaElement) {
      setStatusMessage("Start a direct audio or Livepeer video track to cast.");
      return;
    }

    const wkEl = mediaElement as WebKitMediaElement;
    if (typeof wkEl.webkitShowPlaybackTargetPicker === "function" && airPlayAvailable) {
      try {
        wkEl.webkitShowPlaybackTargetPicker();
        setStatusMessage("Opened AirPlay picker.");
      } catch {
        setStatusMessage("AirPlay picker is unavailable right now.");
      }
      return;
    }

    if ("remote" in mediaElement && mediaElement.remote && typeof mediaElement.remote.prompt === "function") {
      try {
        setStatusMessage("");
        await mediaElement.remote.prompt();
      } catch (err) {
        const name = err instanceof Error ? err.name : "";
        if (name === "AbortError") {
          setStatusMessage("Cast prompt canceled.");
        } else if (name === "NotFoundError") {
          setStatusMessage("No cast devices found on this network.");
        } else if (name === "NotAllowedError") {
          setStatusMessage("Tap Cast again to allow device selection.");
        } else {
          setStatusMessage("Could not open cast picker in this browser.");
        }
      }
      return;
    }

    setStatusMessage("Direct casting is not supported in this browser.");
  }, [airPlayAvailable, mediaElement]);

  return {
    canAirPlay,
    airPlayAvailable,
    canRemotePlayback,
    remoteAvailable,
    remoteState,
    canCastDirectMedia,
    castLabel,
    promptCast,
    statusMessage
  };
}

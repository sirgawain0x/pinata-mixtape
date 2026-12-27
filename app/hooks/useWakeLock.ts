"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type UseWakeLockOptions = {
  initialEnabled?: boolean;
};

export function useWakeLock({ initialEnabled = false }: UseWakeLockOptions = {}) {
  const [supported, setSupported] = useState(false);
  const [enabled, setEnabledState] = useState(initialEnabled);
  const [active, setActive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sentinelRef = useRef<WakeLockSentinel | null>(null);
  const enabledRef = useRef(initialEnabled);
  enabledRef.current = enabled;

  useEffect(() => {
    setSupported(typeof navigator !== "undefined" && "wakeLock" in navigator);
  }, []);

  const releaseLock = useCallback(async () => {
    const sentinel = sentinelRef.current;
    sentinelRef.current = null;
    if (!sentinel) {
      setActive(false);
      return;
    }
    try {
      await sentinel.release();
    } catch {
      // Lock may already be released by the browser.
    } finally {
      setActive(false);
    }
  }, []);

  const acquireLock = useCallback(async () => {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    if (sentinelRef.current && !sentinelRef.current.released) return;

    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (!enabledRef.current) {
        await sentinel.release().catch(() => {});
        return;
      }
      sentinelRef.current = sentinel;
      setActive(true);
      setError(null);
      sentinel.addEventListener(
        "release",
        () => {
          if (sentinelRef.current === sentinel) {
            sentinelRef.current = null;
          }
          setActive(false);
        },
        { once: true }
      );
    } catch (err) {
      setActive(false);
      setError(err instanceof Error ? err.message : "Could not keep the screen awake.");
    }
  }, []);

  useEffect(() => {
    if (!supported) return;
    if (enabled) {
      void acquireLock();
    } else {
      setError(null);
      void releaseLock();
    }
  }, [acquireLock, enabled, releaseLock, supported]);

  useEffect(() => {
    if (!supported || typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && enabledRef.current) {
        void acquireLock();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      enabledRef.current = false;
      void releaseLock();
    };
  }, [acquireLock, releaseLock, supported]);

  const setEnabled = useCallback((next: boolean) => {
    enabledRef.current = next;
    setEnabledState(next);
  }, []);

  const toggle = useCallback(() => {
    setEnabled(!enabledRef.current);
  }, [setEnabled]);

  return {
    supported,
    active,
    enabled,
    toggle,
    setEnabled,
    error
  };
}

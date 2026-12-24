"use client";

import { useEffect, useRef } from "react";
import { usePrivy } from "@privy-io/react-auth";

const AD_FREE_COOKIE_RE = /(?:^|;\s*)crtv_ad_free=1(?:;|$)/;

/**
 * Syncs the shared `.creativeplatform.xyz` `crtv_ad_free` cookie against
 * Creative TV's sovereign Unlock Protocol passes on Base Mainnet.
 * Uses `/app/api/ad-free/sync` because this app runs with `basePath: "/app"`.
 */
export function AdFreeMembershipSync() {
  const { ready, authenticated, user, getAccessToken } = usePrivy();
  const syncedUserRef = useRef<string | null>(null);

  useEffect(() => {
    if (!ready) return;

    if (!authenticated || !user?.id) {
      syncedUserRef.current = null;
      if (AD_FREE_COOKIE_RE.test(document.cookie)) {
        void fetch("/app/api/ad-free/sync", {
          method: "DELETE",
          credentials: "same-origin"
        }).catch(() => undefined);
      }
      return;
    }

    if (syncedUserRef.current === user.id) return;
    syncedUserRef.current = user.id;

    let cancelled = false;
    (async () => {
      try {
        const token = await getAccessToken();
        if (!token || cancelled) return;
        await fetch("/app/api/ad-free/sync", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          credentials: "same-origin"
        });
      } catch {
        // Non-fatal: keep normal experience on transient error.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, authenticated, user?.id, getAccessToken]);

  return null;
}

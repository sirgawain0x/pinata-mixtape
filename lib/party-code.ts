export const PARTY_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const PARTY_CODE_REGEX = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

export type SavedTvPartySession = {
  mixId: number;
  code: string;
  formattedCode: string;
  tvSecret: string;
  pairingOpenUntil: number;
  expiresAt: number;
};

export type PartyPublicState = {
  code: string;
  formattedCode: string;
  mixId: number;
  commandSeq: number;
  lastCommand: string;
  lastCommandPayload: Record<string, unknown>;
  trackIndex: number;
  isPlaying: boolean;
  positionSeconds: number;
  durationSeconds: number;
  sourceKind: string;
  tvOnline: boolean;
  tvHeartbeatAt: number;
  remoteConnected: boolean;
  remoteConnectedAt: number;
  pairingOpenUntil: number;
  expiresAt: number;
};

export function normalizePartyCode(raw: string): string {
  const cleaned = String(raw ?? "")
    .replace(/[\s-]+/g, "")
    .toUpperCase();
  return PARTY_CODE_REGEX.test(cleaned) ? cleaned : "";
}

export function formatPartyCode(code: string): string {
  const normalized = normalizePartyCode(code);
  if (!normalized) return "";
  return `${normalized.slice(0, 3)}-${normalized.slice(3, 6)}`;
}

export function parseSavedTvPartySession(
  raw: string | null,
  expectedMixId: number,
  now = Date.now()
): SavedTvPartySession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SavedTvPartySession> | null;
    if (!parsed || typeof parsed !== "object") return null;
    const code = typeof parsed.code === "string" ? normalizePartyCode(parsed.code) : "";
    const tvSecret = typeof parsed.tvSecret === "string" ? parsed.tvSecret.trim() : "";
    const mixId = Number(parsed.mixId);
    const expiresAt = Number(parsed.expiresAt);
    const pairingOpenUntil = Number(parsed.pairingOpenUntil) || 0;
    if (!code || !tvSecret) return null;
    if (!Number.isSafeInteger(mixId) || mixId !== expectedMixId) return null;
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;
    return {
      mixId,
      code,
      formattedCode: formatPartyCode(code),
      tvSecret,
      pairingOpenUntil,
      expiresAt
    };
  } catch {
    return null;
  }
}

export function resolvePartyPairingUrl(code: string, origin = ""): string {
  const normalized = normalizePartyCode(code);
  if (!normalized) return "";
  const path = `/app/party/${normalized}#pair`;
  const cleanOrigin = origin.trim().replace(/\/+$/, "");
  return cleanOrigin ? `${cleanOrigin}${path}` : path;
}

export function shouldClosePairingAfterSync(
  pairingOpen: boolean,
  pairingOpenUntil: number,
  now = Date.now(),
  serverPairingOpen?: boolean
): boolean {
  if (!pairingOpen) return false;
  if (typeof serverPairingOpen === "boolean") {
    return !serverPairingOpen;
  }
  return pairingOpenUntil <= now;
}

export type TvSyncPairingUiUpdate = {
  shouldClosePairing: boolean;
  notice: string;
};

export function resolveTvSyncPairingUi(params: {
  pairingOpen: boolean;
  wasRemoteConnected: boolean;
  remoteConnected: boolean;
  pairingOpenUntil: number;
  serverPairingOpen?: boolean;
  now?: number;
}): TvSyncPairingUiUpdate {
  const shouldClosePairing = shouldClosePairingAfterSync(
    params.pairingOpen,
    params.pairingOpenUntil,
    params.now,
    params.serverPairingOpen
  );

  if (!params.wasRemoteConnected && params.remoteConnected) {
    return {
      shouldClosePairing,
      notice:
        params.pairingOpen && !shouldClosePairing
          ? "Existing phone remote reconnected — pairing is still open."
          : "Phone remote connected."
    };
  }

  return {
    shouldClosePairing,
    notice: ""
  };
}

export type ClosePairingOutcome =
  | {
      kind: "closed";
      keepPairingOpen: false;
      clearSession: false;
      nextSession: SavedTvPartySession;
      warning: "";
    }
  | {
      kind: "session_gone";
      keepPairingOpen: false;
      clearSession: true;
      nextSession: null;
      warning: "";
    }
  | {
      kind: "failed";
      keepPairingOpen: true;
      clearSession: false;
      nextSession: SavedTvPartySession;
      warning: string;
    };

export function resolveClosePairingOutcome(
  session: SavedTvPartySession,
  response: { ok: boolean; status: number; errorMessage?: string } | { networkError: true }
): ClosePairingOutcome {
  if ("networkError" in response) {
    return {
      kind: "failed",
      keepPairingOpen: true,
      clearSession: false,
      nextSession: session,
      warning:
        "Could not reach the server to close pairing. The pairing code may still be active — try again."
    };
  }
  if (response.status === 404 || response.status === 401) {
    return {
      kind: "session_gone",
      keepPairingOpen: false,
      clearSession: true,
      nextSession: null,
      warning: ""
    };
  }
  if (!response.ok) {
    const detail = response.errorMessage?.trim();
    return {
      kind: "failed",
      keepPairingOpen: true,
      clearSession: false,
      nextSession: session,
      warning: detail
        ? `Could not close pairing (${detail}). The pairing code may still be active — try again.`
        : "Could not close pairing on the server. The pairing code may still be active — try again."
    };
  }
  return {
    kind: "closed",
    keepPairingOpen: false,
    clearSession: false,
    nextSession: { ...session, pairingOpenUntil: 0 },
    warning: ""
  };
}

export async function requestClosePartyPairing(
  session: SavedTvPartySession,
  fetchImpl: typeof fetch = fetch
): Promise<ClosePairingOutcome> {
  try {
    const res = await fetchImpl(`/app/api/party/${encodeURIComponent(session.code)}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Party-Tv-Secret": session.tvSecret
      },
      body: JSON.stringify({ action: "close_pairing" }),
      keepalive: true
    });
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    const errorMessage = typeof data.error === "string" ? data.error : undefined;
    return resolveClosePairingOutcome(session, {
      ok: res.ok,
      status: res.status,
      errorMessage
    });
  } catch {
    return resolveClosePairingOutcome(session, { networkError: true });
  }
}


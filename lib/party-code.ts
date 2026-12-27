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
  now = Date.now()
): boolean {
  return pairingOpen && pairingOpenUntil <= now;
}

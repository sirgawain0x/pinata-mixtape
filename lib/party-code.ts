export const PARTY_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const PARTY_CODE_REGEX = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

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

import crypto from "node:crypto";
import { z } from "zod";
import {
  formatPartyCode,
  normalizePartyCode,
  PARTY_CODE_ALPHABET,
  type PartyPublicState
} from "./party-code";
import { sqlAll, sqlGet, sqlRun } from "./sql-bridge";

export { formatPartyCode, normalizePartyCode, PARTY_CODE_ALPHABET, type PartyPublicState };
export const PARTY_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const PARTY_PAIRING_WINDOW_MS = 5 * 60 * 1000;
export const PARTY_TV_ONLINE_WINDOW_MS = 15 * 1000;
export const MAX_REMOTE_TOKENS = 4;

export type PartyQueuedCommand = {
  seq: number;
  command: string;
  payload: Record<string, unknown>;
};

export function hashPartySecret(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

export function verifyPartySecretHash(secret: string, expectedHex: string): boolean {
  if (!secret || !expectedHex) return false;
  if (!/^[0-9a-f]{64}$/i.test(expectedHex)) return false;
  const actualBuf = Buffer.from(hashPartySecret(secret), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function generatePartyCode(): string {
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += PARTY_CODE_ALPHABET[bytes[i]! % PARTY_CODE_ALPHABET.length];
  }
  return out;
}

function generateSecret(byteLength: number): string {
  return crypto.randomBytes(byteLength).toString("base64url");
}

export const partyCommandSchema = z
  .object({
    command: z.enum([
      "play",
      "pause",
      "toggle",
      "next",
      "previous",
      "select_track",
      "seek",
      "ping"
    ]),
    trackIndex: z.number().int().min(0).max(500).optional(),
    positionSeconds: z.number().finite().min(0).max(86400).optional()
  })
  .superRefine((value, ctx) => {
    if (value.command === "select_track" && value.trackIndex === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["trackIndex"],
        message: "trackIndex is required for select_track."
      });
    }
    if (value.command === "seek" && value.positionSeconds === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["positionSeconds"],
        message: "positionSeconds is required for seek."
      });
    }
  });

export type PartyCommand = z.infer<typeof partyCommandSchema>;

export const partyTvSyncSchema = z.object({
  trackIndex: z.number().int().min(0).max(500),
  isPlaying: z.boolean(),
  positionSeconds: z.number().finite().min(0).max(86400).default(0),
  durationSeconds: z.number().finite().min(0).max(86400).default(0),
  sourceKind: z.string().max(32).default(""),
  afterSeq: z.number().int().min(0).optional(),
  mixId: z.number().int().min(1).optional()
});

export type PartyTvSyncInput = z.infer<typeof partyTvSyncSchema>;

export const partyManageSchema = z.object({
  action: z.enum(["reopen_pairing", "close_pairing", "revoke_remotes", "end"])
});

export type PartyManageAction = z.infer<typeof partyManageSchema>["action"];

type PartySessionRow = {
  code: string;
  mix_id: number;
  tv_secret_hash: string;
  remote_token_hashes: string;
  pairing_open_until: number;
  command_seq: number;
  last_command: string;
  last_command_payload: string;
  tv_track_index: number;
  tv_is_playing: number;
  tv_position_seconds: number;
  tv_duration_seconds: number;
  tv_source_kind: string;
  tv_heartbeat_at: number;
  remote_connected_at: number;
  created_at: number;
  expires_at: number;
};

type PartyCommandRow = {
  seq: number;
  command: string;
  payload: string;
};

export type PartySessionRecord = {
  code: string;
  formattedCode: string;
  mixId: number;
  tvSecretHash: string;
  rawRemoteTokenHashes: string;
  remoteTokenHashes: string[];
  pairingOpenUntil: number;
  commandSeq: number;
  lastCommand: string;
  lastCommandPayload: Record<string, unknown>;
  tvTrackIndex: number;
  tvIsPlaying: boolean;
  tvPositionSeconds: number;
  tvDurationSeconds: number;
  tvSourceKind: string;
  tvHeartbeatAt: number;
  remoteConnectedAt: number;
  createdAt: number;
  expiresAt: number;
};

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function parsePayloadObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapRow(row: PartySessionRow): PartySessionRecord {
  const rawRemoteTokenHashes = typeof row.remote_token_hashes === "string" ? row.remote_token_hashes : "[]";
  return {
    code: row.code,
    formattedCode: formatPartyCode(row.code),
    mixId: Number(row.mix_id),
    tvSecretHash: row.tv_secret_hash,
    rawRemoteTokenHashes,
    remoteTokenHashes: parseStringArray(rawRemoteTokenHashes),
    pairingOpenUntil: Number(row.pairing_open_until) || 0,
    commandSeq: Number(row.command_seq) || 0,
    lastCommand: row.last_command || "",
    lastCommandPayload: parsePayloadObject(row.last_command_payload),
    tvTrackIndex: Number(row.tv_track_index) || 0,
    tvIsPlaying: Boolean(row.tv_is_playing),
    tvPositionSeconds: Number(row.tv_position_seconds) || 0,
    tvDurationSeconds: Number(row.tv_duration_seconds) || 0,
    tvSourceKind: row.tv_source_kind || "",
    tvHeartbeatAt: Number(row.tv_heartbeat_at) || 0,
    remoteConnectedAt: Number(row.remote_connected_at) || 0,
    createdAt: Number(row.created_at) || 0,
    expiresAt: Number(row.expires_at) || 0
  };
}

export function toPartyPublicState(
  session: PartySessionRecord,
  now = Date.now()
): PartyPublicState {
  return {
    code: session.code,
    formattedCode: session.formattedCode,
    mixId: session.mixId,
    commandSeq: session.commandSeq,
    lastCommand: session.lastCommand,
    lastCommandPayload: session.lastCommandPayload,
    trackIndex: session.tvTrackIndex,
    isPlaying: session.tvIsPlaying,
    positionSeconds: session.tvPositionSeconds,
    durationSeconds: session.tvDurationSeconds,
    sourceKind: session.tvSourceKind,
    tvOnline: session.tvHeartbeatAt > 0 && now - session.tvHeartbeatAt <= PARTY_TV_ONLINE_WINDOW_MS,
    tvHeartbeatAt: session.tvHeartbeatAt,
    remoteConnected:
      session.remoteConnectedAt > 0 && now - session.remoteConnectedAt <= PARTY_TV_ONLINE_WINDOW_MS,
    remoteConnectedAt: session.remoteConnectedAt,
    pairingOpenUntil: session.pairingOpenUntil,
    expiresAt: session.expiresAt
  };
}

export async function pruneExpiredPartySessions(now = Date.now()): Promise<void> {
  await sqlRun(`DELETE FROM party_sessions WHERE expires_at <= ?`, [now]);
}

export async function createPartySession(mixId: number, now = Date.now()) {
  await pruneExpiredPartySessions(now);
  const tvSecret = generateSecret(32);
  const tvSecretHash = hashPartySecret(tvSecret);
  const pairingOpenUntil = now + PARTY_PAIRING_WINDOW_MS;
  const expiresAt = now + PARTY_SESSION_TTL_MS;

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generatePartyCode();
    try {
      await sqlRun(
        `INSERT INTO party_sessions (
          code, mix_id, tv_secret_hash, remote_token_hashes, pairing_open_until,
          command_seq, last_command, last_command_payload,
          tv_track_index, tv_is_playing, tv_position_seconds, tv_duration_seconds,
          tv_source_kind, tv_heartbeat_at, remote_connected_at, created_at, expires_at
        ) VALUES (?, ?, ?, '[]', ?, 0, '', '{}', 0, 0, 0, 0, '', ?, 0, ?, ?)`,
        [code, mixId, tvSecretHash, pairingOpenUntil, now, now, expiresAt]
      );
      return {
        code,
        formattedCode: formatPartyCode(code),
        mixId,
        tvSecret,
        pairingOpenUntil,
        expiresAt
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      if (!msg.toLowerCase().includes("unique") && !msg.toLowerCase().includes("primary key")) {
        throw error;
      }
    }
  }
  throw new Error("Could not generate a unique party session code.");
}

export async function getPartySession(
  rawCode: string,
  now = Date.now()
): Promise<PartySessionRecord | null> {
  const code = normalizePartyCode(rawCode);
  if (!code) return null;
  const row = await sqlGet<PartySessionRow>(`SELECT * FROM party_sessions WHERE code = ?`, [code]);
  if (!row) return null;
  const session = mapRow(row);
  if (session.expiresAt <= now) {
    await sqlRun(`DELETE FROM party_sessions WHERE code = ?`, [code]);
    return null;
  }
  return session;
}

export function authorizePartyRemote(session: PartySessionRecord, token: string): boolean {
  if (!token) return false;
  let matched = false;
  for (const hash of session.remoteTokenHashes) {
    if (verifyPartySecretHash(token, hash)) {
      matched = true;
    }
  }
  return matched;
}

export function authorizePartyTv(session: PartySessionRecord, tvSecret: string): boolean {
  return verifyPartySecretHash(tvSecret, session.tvSecretHash);
}

export async function touchPartyRemote(code: string, now = Date.now()): Promise<void> {
  const normalized = normalizePartyCode(code);
  if (!normalized) return;
  await sqlRun(`UPDATE party_sessions SET remote_connected_at = ? WHERE code = ?`, [
    now,
    normalized
  ]);
}

export async function claimPartyRemote(
  rawCode: string,
  now = Date.now()
): Promise<
  | { status: "not_found" }
  | { status: "pairing_closed" }
  | { status: "ok"; remoteToken: string; state: PartyPublicState; mixId: number }
> {
  const session = await getPartySession(rawCode, now);
  if (!session) return { status: "not_found" };
  if (session.pairingOpenUntil <= now) return { status: "pairing_closed" };

  const remoteToken = generateSecret(24);
  const nextHashes = [...session.remoteTokenHashes, hashPartySecret(remoteToken)].slice(
    -MAX_REMOTE_TOKENS
  );
  const nextHashesJson = JSON.stringify(nextHashes);

  // Enforce exclusive single-winner pairing atomically in SQL.
  const result = await sqlRun(
    `UPDATE party_sessions
     SET remote_token_hashes = ?,
         pairing_open_until = 0,
         remote_connected_at = ?
     WHERE code = ?
       AND pairing_open_until > ?
       AND expires_at > ?
       AND remote_token_hashes = ?`,
    [nextHashesJson, now, session.code, now, now, session.rawRemoteTokenHashes]
  );

  if (result.changes !== 1) {
    const latest = await getPartySession(session.code, now);
    if (!latest) return { status: "not_found" };
    return { status: "pairing_closed" };
  }

  const updated: PartySessionRecord = {
    ...session,
    rawRemoteTokenHashes: nextHashesJson,
    remoteTokenHashes: nextHashes,
    pairingOpenUntil: 0,
    remoteConnectedAt: now
  };
  return {
    status: "ok",
    remoteToken,
    state: toPartyPublicState(updated, now),
    mixId: session.mixId
  };
}

export async function sendPartyCommand(
  rawCode: string,
  remoteToken: string,
  input: PartyCommand,
  now = Date.now()
): Promise<
  | { status: "not_found" }
  | { status: "unauthorized" }
  | { status: "ok"; state: PartyPublicState }
> {
  const session = await getPartySession(rawCode, now);
  if (!session) return { status: "not_found" };
  if (!authorizePartyRemote(session, remoteToken)) return { status: "unauthorized" };

  if (input.command === "ping") {
    await sqlRun(`UPDATE party_sessions SET remote_connected_at = ? WHERE code = ?`, [
      now,
      session.code
    ]);
    return {
      status: "ok",
      state: toPartyPublicState({ ...session, remoteConnectedAt: now }, now)
    };
  }

  const payload: Record<string, unknown> = {};
  if (input.trackIndex !== undefined) payload.trackIndex = input.trackIndex;
  if (input.positionSeconds !== undefined) payload.positionSeconds = input.positionSeconds;
  const payloadJson = JSON.stringify(payload);

  const inserted = await sqlRun(
    `INSERT INTO party_commands (session_code, command, payload, created_at)
     VALUES (?, ?, ?, ?)`,
    [session.code, input.command, payloadJson, now]
  );
  const seq = Number(inserted.lastInsertRowid) || session.commandSeq + 1;

  await sqlRun(
    `UPDATE party_sessions
     SET command_seq = CASE WHEN ? > command_seq THEN ? ELSE command_seq END,
         last_command = ?,
         last_command_payload = ?,
         remote_connected_at = ?
     WHERE code = ?`,
    [seq, seq, input.command, payloadJson, now, session.code]
  );

  const fresh = await getPartySession(session.code, now);
  if (!fresh) return { status: "not_found" };
  return { status: "ok", state: toPartyPublicState(fresh, now) };
}

export async function syncPartyTv(
  rawCode: string,
  tvSecret: string,
  input: PartyTvSyncInput,
  now = Date.now()
): Promise<
  | { status: "not_found" }
  | { status: "unauthorized" }
  | {
      status: "ok";
      commandSeq: number;
      lastCommand: string;
      lastCommandPayload: Record<string, unknown>;
      commands: PartyQueuedCommand[];
      remoteConnected: boolean;
      pairingOpen: boolean;
      pairingOpenUntil: number;
      expiresAt: number;
    }
> {
  const session = await getPartySession(rawCode, now);
  if (!session) return { status: "not_found" };
  if (!authorizePartyTv(session, tvSecret)) return { status: "unauthorized" };
  if (input.mixId !== undefined && input.mixId !== session.mixId) {
    return { status: "unauthorized" };
  }

  await sqlRun(
    `UPDATE party_sessions
     SET tv_track_index = ?,
         tv_is_playing = ?,
         tv_position_seconds = ?,
         tv_duration_seconds = ?,
         tv_source_kind = ?,
         tv_heartbeat_at = ?
     WHERE code = ?`,
    [
      input.trackIndex,
      input.isPlaying ? 1 : 0,
      input.positionSeconds,
      input.durationSeconds,
      input.sourceKind,
      now,
      session.code
    ]
  );

  let commands: PartyQueuedCommand[] = [];
  let commandSeq = session.commandSeq;
  if (input.afterSeq !== undefined) {
    await sqlRun(`DELETE FROM party_commands WHERE session_code = ? AND seq <= ?`, [
      session.code,
      input.afterSeq
    ]);
    const rows = await sqlAll<PartyCommandRow>(
      `SELECT seq, command, payload
       FROM party_commands
       WHERE session_code = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT 50`,
      [session.code, input.afterSeq]
    );
    commands = rows.map((row) => ({
      seq: Number(row.seq),
      command: row.command,
      payload: parsePayloadObject(row.payload)
    }));
    if (commands.length > 0) {
      commandSeq = Math.max(commandSeq, commands[commands.length - 1]!.seq);
    }
  }

  const remoteConnected =
    session.remoteConnectedAt > 0 && now - session.remoteConnectedAt <= PARTY_TV_ONLINE_WINDOW_MS;
  const pairingOpen = session.pairingOpenUntil > now;

  return {
    status: "ok",
    commandSeq,
    lastCommand: session.lastCommand,
    lastCommandPayload: session.lastCommandPayload,
    commands,
    remoteConnected,
    pairingOpen,
    pairingOpenUntil: pairingOpen ? session.pairingOpenUntil : 0,
    expiresAt: session.expiresAt
  };
}

export async function managePartySession(
  rawCode: string,
  tvSecret: string,
  action: PartyManageAction,
  now = Date.now()
): Promise<
  | { status: "not_found" }
  | { status: "unauthorized" }
  | { status: "ok"; pairingOpenUntil: number }
  | { status: "ok"; pairingOpenUntil: 0; revoked: true }
  | { status: "ok"; ended: true }
> {
  const session = await getPartySession(rawCode, now);
  if (!session) return { status: "not_found" };
  if (!authorizePartyTv(session, tvSecret)) return { status: "unauthorized" };

  if (action === "reopen_pairing") {
    const pairingOpenUntil = now + PARTY_PAIRING_WINDOW_MS;
    await sqlRun(`UPDATE party_sessions SET pairing_open_until = ? WHERE code = ?`, [
      pairingOpenUntil,
      session.code
    ]);
    return { status: "ok", pairingOpenUntil };
  }

  if (action === "close_pairing") {
    await sqlRun(`UPDATE party_sessions SET pairing_open_until = 0 WHERE code = ?`, [
      session.code
    ]);
    return { status: "ok", pairingOpenUntil: 0 };
  }

  if (action === "revoke_remotes") {
    await sqlRun(
      `UPDATE party_sessions
       SET remote_token_hashes = '[]', remote_connected_at = 0, pairing_open_until = 0
       WHERE code = ?`,
      [session.code]
    );
    return { status: "ok", pairingOpenUntil: 0, revoked: true };
  }

  await sqlRun(`DELETE FROM party_sessions WHERE code = ?`, [session.code]);
  return { status: "ok", ended: true };
}

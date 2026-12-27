import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getSqliteDatabase } from "../lib/db";
import {
  applyPartyRemoteCommands,
  resolvePlaybackToggleIntent,
  transitionSyncPlaybackState,
  type SyncPlaybackState
} from "../lib/mix-playback-state";
import {
  parseSavedTvPartySession,
  requestClosePartyPairing,
  resolveClosePairingOutcome,
  resolvePartyPairingUrl,
  resolveTvSyncPairingUi,
  shouldClosePairingAfterSync,
  type SavedTvPartySession
} from "../lib/party-code";
import {
  authorizePartyRemote,
  authorizePartyTv,
  claimPartyRemote,
  createPartySession,
  formatPartyCode,
  getPartySession,
  hashPartySecret,
  managePartySession,
  normalizePartyCode,
  PARTY_PAIRING_WINDOW_MS,
  PARTY_SESSION_TTL_MS,
  partyCommandSchema,
  partyManageSchema,
  partyTvSyncSchema,
  sendPartyCommand,
  syncPartyTv,
  toPartyPublicState,
  touchPartyRemote,
  verifyPartySecretHash
} from "../lib/party-sessions";
import { POST as createPartyRoute } from "../app/api/party/route";
import { GET as getPartyRoute, PATCH as patchPartyRoute } from "../app/api/party/[code]/route";
import { POST as claimPartyRoute } from "../app/api/party/[code]/claim/route";
import { POST as commandPartyRoute } from "../app/api/party/[code]/command/route";
import { POST as tvSyncPartyRoute } from "../app/api/party/[code]/tv-sync/route";
import { sqlAll, sqlRun } from "../lib/sql-bridge";

test("normalizePartyCode and formatPartyCode validate and format unambiguous codes", () => {
  assert.equal(normalizePartyCode("abc-def"), "ABCDEF");
  assert.equal(normalizePartyCode(" 234 567 "), "234567");
  assert.equal(normalizePartyCode("ABC0EF"), "");
  assert.equal(normalizePartyCode("AB1DEF"), "");
  assert.equal(normalizePartyCode("ABCIOF"), "");
  assert.equal(normalizePartyCode("ABCDE"), "");
  assert.equal(formatPartyCode("abcdef"), "ABC-DEF");
  assert.equal(formatPartyCode("bad"), "");
});

test("hashPartySecret and verifyPartySecretHash use constant-time hex checks", () => {
  const hash = hashPartySecret("secret-token-value");
  assert.equal(hash.length, 64);
  assert.equal(verifyPartySecretHash("secret-token-value", hash), true);
  assert.equal(verifyPartySecretHash("wrong-token-value", hash), false);
  assert.equal(verifyPartySecretHash("secret-token-value", "not-hex"), false);
  assert.equal(verifyPartySecretHash("", hash), false);
});

test("Zod schemas reject invalid party payloads", () => {
  assert.equal(partyCommandSchema.safeParse({ command: "play" }).success, true);
  assert.equal(partyCommandSchema.safeParse({ command: "select_track" }).success, false);
  assert.equal(partyCommandSchema.safeParse({ command: "select_track", trackIndex: 2 }).success, true);
  assert.equal(partyCommandSchema.safeParse({ command: "seek" }).success, false);
  assert.equal(partyCommandSchema.safeParse({ command: "seek", positionSeconds: 45 }).success, true);
  assert.equal(
    partyTvSyncSchema.safeParse({ trackIndex: 0, isPlaying: true, positionSeconds: 12, afterSeq: 0, mixId: 42 }).success,
    true
  );
  assert.equal(partyTvSyncSchema.safeParse({ trackIndex: -1, isPlaying: true }).success, false);
  assert.equal(partyTvSyncSchema.safeParse({ trackIndex: 0, isPlaying: true, afterSeq: -1 }).success, false);
  assert.equal(partyManageSchema.safeParse({ action: "revoke_remotes" }).success, true);
  assert.equal(partyManageSchema.safeParse({ action: "delete_all" }).success, false);
});

test("party-code helpers keep QR URLs secret-free, close expired pairing, and isolate saved sessions by mixId", () => {
  assert.equal(
    resolvePartyPairingUrl("abc-def", "https://mixtape.creativeplatform.xyz/"),
    "https://mixtape.creativeplatform.xyz/app/party/ABCDEF#pair"
  );
  assert.equal(resolvePartyPairingUrl("bad", "https://mixtape.creativeplatform.xyz"), "");

  const now = 1_700_000_000_000;
  assert.equal(shouldClosePairingAfterSync(true, 0, now), true);
  assert.equal(shouldClosePairingAfterSync(true, now - 1, now), true);
  assert.equal(shouldClosePairingAfterSync(true, now + 5000, now), false);
  assert.equal(shouldClosePairingAfterSync(false, 0, now), false);

  const validRaw = JSON.stringify({
    mixId: 42,
    code: "abcdef",
    formattedCode: "ABC-DEF",
    tvSecret: "tv-secret",
    pairingOpenUntil: now + 60_000,
    expiresAt: now + 600_000
  });
  const parsed = parseSavedTvPartySession(validRaw, 42, now);
  assert.ok(parsed);
  assert.equal(parsed.code, "ABCDEF");
  assert.equal(parsed.mixId, 42);

  // Mix mismatch, null, malformed, and expired sessions are rejected.
  assert.equal(parseSavedTvPartySession(validRaw, 99, now), null);
  assert.equal(parseSavedTvPartySession(null, 42, now), null);
  assert.equal(parseSavedTvPartySession("{bad json", 42, now), null);
  assert.equal(parseSavedTvPartySession(validRaw, 42, now + 600_001), null);
});

test("party session DB lifecycle and PR #92 regression fixes", async (t) => {
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  delete process.env.VERCEL;
  const cwd = process.cwd();
  const directory = await mkdtemp(path.join(tmpdir(), "party-sessions-"));
  process.chdir(directory);
  t.after(async () => {
    getSqliteDatabase().close();
    process.chdir(cwd);
    await rm(directory, { recursive: true, force: true });
  });

  await sqlRun(`INSERT INTO mixes (id, title, is_public) VALUES (42, 'Party Mix', 1), (43, 'Other Mix', 1)`);

  const baseNow = 1_700_000_000_000;
  const created = await createPartySession(42, baseNow);
  assert.equal(created.code.length, 6);
  assert.equal(created.formattedCode, formatPartyCode(created.code));
  assert.equal(created.mixId, 42);
  assert.ok(created.tvSecret.length > 20);
  assert.equal("remoteToken" in created, false);
  assert.equal(created.pairingOpenUntil, baseNow + PARTY_PAIRING_WINDOW_MS);

  const loaded = await getPartySession(created.code, baseNow + 1000);
  assert.ok(loaded);
  assert.equal(authorizePartyTv(loaded, created.tvSecret), true);
  assert.equal(authorizePartyTv(loaded, "bad-secret"), false);
  assert.equal(loaded.remoteTokenHashes.length, 0);
  assert.equal(toPartyPublicState(loaded, baseNow + 1000).remoteConnected, false);

  // touchPartyRemote flips remoteConnected to true immediately.
  await touchPartyRemote(created.code, baseNow + 1500);
  const touched = await getPartySession(created.code, baseNow + 1500);
  assert.ok(touched);
  assert.equal(toPartyPublicState(touched, baseNow + 1600).remoteConnected, true);

  // Finding 1: concurrent claims allow strictly ONE winner.
  const raceResults = await Promise.all([
    claimPartyRemote(created.code, baseNow + 2000),
    claimPartyRemote(created.code, baseNow + 2000),
    claimPartyRemote(created.code, baseNow + 2000)
  ]);
  const winners = raceResults.filter((r) => r.status === "ok");
  const losers = raceResults.filter((r) => r.status === "pairing_closed");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 2);
  const claimed = winners[0]!;
  assert.equal(claimed.mixId, 42);
  assert.equal(claimed.state.pairingOpenUntil, 0);

  const postClaim = await getPartySession(created.code, baseNow + 2100);
  assert.ok(postClaim);
  assert.equal(postClaim.remoteTokenHashes.length, 1);
  assert.equal(authorizePartyRemote(postClaim, claimed.remoteToken), true);

  // Second claim while closed is rejected.
  const secondClaim = await claimPartyRemote(created.code, baseNow + 2500);
  assert.equal(secondClaim.status, "pairing_closed");

  // Finding 2: closing pairing prevents subsequent claims immediately.
  const reopen = await managePartySession(created.code, created.tvSecret, "reopen_pairing", baseNow + 2600);
  assert.equal(reopen.status, "ok");
  const closed = await managePartySession(created.code, created.tvSecret, "close_pairing", baseNow + 2700);
  assert.deepEqual(closed, { status: "ok", pairingOpenUntil: 0 });
  assert.equal((await claimPartyRemote(created.code, baseNow + 2800)).status, "pairing_closed");

  // Ping updates heartbeat without queueing a command or bumping commandSeq.
  const ping = await sendPartyCommand(created.code, claimed.remoteToken, { command: "ping" }, baseNow + 3000);
  assert.equal(ping.status, "ok");
  assert.equal(ping.state.commandSeq, 0);
  assert.equal(ping.state.remoteConnected, true);

  // Unauthorized command is rejected.
  const badCmd = await sendPartyCommand(created.code, "wrong-token", { command: "next" }, baseNow + 3100);
  assert.equal(badCmd.status, "unauthorized");

  // Finding 3: rapid commands between TV polls are ALL preserved in order and pruned on ack.
  const cmd1 = await sendPartyCommand(created.code, claimed.remoteToken, { command: "next" }, baseNow + 3200);
  const cmd2 = await sendPartyCommand(created.code, claimed.remoteToken, { command: "next" }, baseNow + 3210);
  const cmd3 = await sendPartyCommand(
    created.code,
    claimed.remoteToken,
    { command: "select_track", trackIndex: 4 },
    baseNow + 3220
  );
  assert.equal(cmd1.status, "ok");
  assert.equal(cmd2.status, "ok");
  assert.equal(cmd3.status, "ok");
  assert.equal(cmd3.state.lastCommand, "select_track");
  assert.deepEqual(cmd3.state.lastCommandPayload, { trackIndex: 4 });

  // Initial sync without afterSeq does NOT replay stale commands.
  const initialSync = await syncPartyTv(
    created.code,
    created.tvSecret,
    { mixId: 42, trackIndex: 0, isPlaying: false, positionSeconds: 0, durationSeconds: 100, sourceKind: "pinata" },
    baseNow + 3250
  );
  assert.equal(initialSync.status, "ok");
  assert.deepEqual(initialSync.commands, []);
  assert.equal(initialSync.commandSeq, cmd3.state.commandSeq);

  // Finding 4: sync with mismatched mixId is rejected as unauthorized.
  const wrongMixSync = await syncPartyTv(
    created.code,
    created.tvSecret,
    { mixId: 43, trackIndex: 0, isPlaying: true, positionSeconds: 1, durationSeconds: 100, sourceKind: "pinata", afterSeq: 0 },
    baseNow + 3260
  );
  assert.equal(wrongMixSync.status, "unauthorized");

  // Wrong TV secret is rejected.
  const badSync = await syncPartyTv(
    created.code,
    "wrong-tv-secret",
    { mixId: 42, trackIndex: 3, isPlaying: true, positionSeconds: 10, durationSeconds: 200, sourceKind: "pinata", afterSeq: 0 },
    baseNow + 3300
  );
  assert.equal(badSync.status, "unauthorized");

  // Polling with afterSeq: 0 drains all 3 queued commands in strict ascending seq order.
  const sync = await syncPartyTv(
    created.code,
    created.tvSecret,
    { mixId: 42, trackIndex: 3, isPlaying: true, positionSeconds: 10, durationSeconds: 200, sourceKind: "pinata", afterSeq: 0 },
    baseNow + 3300
  );
  assert.equal(sync.status, "ok");
  assert.equal(sync.commands.length, 3);
  assert.deepEqual(
    sync.commands.map((c) => [c.command, c.payload]),
    [
      ["next", {}],
      ["next", {}],
      ["select_track", { trackIndex: 4 }]
    ]
  );
  assert.ok(sync.commands[0]!.seq < sync.commands[1]!.seq);
  assert.ok(sync.commands[1]!.seq < sync.commands[2]!.seq);
  assert.equal(sync.commandSeq, sync.commands[2]!.seq);
  assert.equal(sync.remoteConnected, true);

  // Acknowledging last seq prunes all delivered commands from party_commands.
  const ackSync = await syncPartyTv(
    created.code,
    created.tvSecret,
    { mixId: 42, trackIndex: 4, isPlaying: true, positionSeconds: 12, durationSeconds: 200, sourceKind: "pinata", afterSeq: sync.commandSeq },
    baseNow + 3400
  );
  assert.equal(ackSync.status, "ok");
  assert.deepEqual(ackSync.commands, []);
  const remaining = await sqlAll<{ seq: number }>(
    `SELECT seq FROM party_commands WHERE session_code = ?`,
    [created.code]
  );
  assert.equal(remaining.length, 0);

  // Revoking remotes clears all token hashes and closes pairing.
  const revoke = await managePartySession(created.code, created.tvSecret, "revoke_remotes", baseNow + 5000);
  assert.deepEqual(revoke, { status: "ok", pairingOpenUntil: 0, revoked: true });
  const afterRevokeSession = await getPartySession(created.code, baseNow + 5050);
  assert.ok(afterRevokeSession);
  assert.equal(afterRevokeSession.remoteTokenHashes.length, 0);
  assert.equal(
    (await sendPartyCommand(created.code, claimed.remoteToken, { command: "pause" }, baseNow + 5100)).status,
    "unauthorized"
  );

  // Expiration removes the session.
  const expired = await getPartySession(created.code, baseNow + PARTY_SESSION_TTL_MS + 1);
  assert.equal(expired, null);

  // End deletes an active session.
  const created2 = await createPartySession(42, baseNow + 6000);
  const ended = await managePartySession(created2.code, created2.tvSecret, "end", baseNow + 6100);
  assert.equal(ended.status, "ok");
  assert.equal(await getPartySession(created2.code, baseNow + 6200), null);

  // Route handler integration assertions (Cache-Control: no-store, auth checks, close_pairing, command queue, mix isolation)
  const createRes = await createPartyRoute(
    new Request("http://localhost/app/api/party", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.1" },
      body: JSON.stringify({ mixId: 42 })
    })
  );
  assert.equal(createRes.status, 201);
  assert.equal(createRes.headers.get("cache-control"), "no-store");
  const routeSession = (await createRes.json()) as {
    code: string;
    mixId: number;
    tvSecret: string;
  };
  assert.equal(routeSession.mixId, 42);
  assert.equal("remoteToken" in routeSession, false);
  const paramsCtx = { params: Promise.resolve({ code: routeSession.code }) };

  // Unauthorized GET, command, and tv-sync return 401.
  const unauthGet = await getPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`),
    paramsCtx
  );
  assert.equal(unauthGet.status, 401);
  assert.equal(unauthGet.headers.get("cache-control"), "no-store");

  const unauthCmd = await commandPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-party-token": "wrong", "x-forwarded-for": "10.0.0.2" },
      body: JSON.stringify({ command: "play" })
    }),
    paramsCtx
  );
  assert.equal(unauthCmd.status, 401);

  const unauthSync = await tvSyncPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/tv-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-party-tv-secret": "wrong", "x-forwarded-for": "10.0.0.3" },
      body: JSON.stringify({ trackIndex: 0, isPlaying: false })
    }),
    paramsCtx
  );
  assert.equal(unauthSync.status, 401);

  // PATCH close_pairing blocks claiming via HTTP with 403.
  const closeRes = await patchPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-party-tv-secret": routeSession.tvSecret },
      body: JSON.stringify({ action: "close_pairing" })
    }),
    paramsCtx
  );
  assert.equal(closeRes.status, 200);
  const blockedClaim = await claimPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/claim`, {
      method: "POST",
      headers: { "x-forwarded-for": "10.0.0.4" }
    }),
    paramsCtx
  );
  assert.equal(blockedClaim.status, 403);

  // Reopen, claim once (200), second claim returns 403.
  const reopenRes = await patchPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-party-tv-secret": routeSession.tvSecret },
      body: JSON.stringify({ action: "reopen_pairing" })
    }),
    paramsCtx
  );
  assert.equal(reopenRes.status, 200);

  const claimRes1 = await claimPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/claim`, {
      method: "POST",
      headers: { "x-forwarded-for": "10.0.0.5" }
    }),
    paramsCtx
  );
  assert.equal(claimRes1.status, 200);
  assert.equal(claimRes1.headers.get("cache-control"), "no-store");
  const claimedRoute = (await claimRes1.json()) as { remoteToken: string };

  const claimRes2 = await claimPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/claim`, {
      method: "POST",
      headers: { "x-forwarded-for": "10.0.0.6" }
    }),
    paramsCtx
  );
  assert.equal(claimRes2.status, 403);

  // Remote GET poll sets remoteConnected=true.
  const remoteGet = await getPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      headers: { "x-party-token": claimedRoute.remoteToken }
    }),
    paramsCtx
  );
  assert.equal(remoteGet.status, 200);
  assert.equal(remoteGet.headers.get("cache-control"), "no-store");
  const remoteGetBody = (await remoteGet.json()) as { state: { remoteConnected: boolean } };
  assert.equal(remoteGetBody.state.remoteConnected, true);

  // Two rapid commands both arrive in tv-sync response.
  const cmdRes1 = await commandPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-token": claimedRoute.remoteToken,
        "x-forwarded-for": "10.0.0.7"
      },
      body: JSON.stringify({ command: "next" })
    }),
    paramsCtx
  );
  const cmdRes2 = await commandPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-token": claimedRoute.remoteToken,
        "x-forwarded-for": "10.0.0.8"
      },
      body: JSON.stringify({ command: "pause" })
    }),
    paramsCtx
  );
  assert.equal(cmdRes1.status, 200);
  assert.equal(cmdRes2.status, 200);

  const wrongMixRes = await tvSyncPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/tv-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-tv-secret": routeSession.tvSecret,
        "x-forwarded-for": "10.0.0.9"
      },
      body: JSON.stringify({ mixId: 43, afterSeq: 0, trackIndex: 0, isPlaying: false })
    }),
    paramsCtx
  );
  assert.equal(wrongMixRes.status, 401);

  const syncRes = await tvSyncPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/tv-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-tv-secret": routeSession.tvSecret,
        "x-forwarded-for": "10.0.0.10"
      },
      body: JSON.stringify({ mixId: 42, afterSeq: 0, trackIndex: 1, isPlaying: true, positionSeconds: 5, durationSeconds: 180 })
    }),
    paramsCtx
  );
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.headers.get("cache-control"), "no-store");
  const syncBody = (await syncRes.json()) as {
    commandSeq: number;
    lastCommand: string;
    commands: Array<{ seq: number; command: string }>;
    remoteConnected: boolean;
  };
  assert.equal(syncBody.lastCommand, "pause");
  assert.deepEqual(
    syncBody.commands.map((c) => c.command),
    ["next", "pause"]
  );
  assert.equal(syncBody.commandSeq, syncBody.commands[1]!.seq);
  assert.equal(syncBody.remoteConnected, true);

  // Two rapid "toggle" commands sent before one tv-sync poll both arrive and cancel out synchronously.
  const toggle1 = await commandPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-token": claimedRoute.remoteToken,
        "x-forwarded-for": "10.0.0.11"
      },
      body: JSON.stringify({ command: "toggle" })
    }),
    paramsCtx
  );
  const toggle2 = await commandPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-token": claimedRoute.remoteToken,
        "x-forwarded-for": "10.0.0.12"
      },
      body: JSON.stringify({ command: "toggle" })
    }),
    paramsCtx
  );
  assert.equal(toggle1.status, 200);
  assert.equal(toggle2.status, 200);

  const toggleSyncRes = await tvSyncPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/tv-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-tv-secret": routeSession.tvSecret,
        "x-forwarded-for": "10.0.0.13"
      },
      body: JSON.stringify({ mixId: 42, afterSeq: syncBody.commandSeq, trackIndex: 1, isPlaying: false })
    }),
    paramsCtx
  );
  assert.equal(toggleSyncRes.status, 200);
  const toggleSyncBody = (await toggleSyncRes.json()) as {
    commands: Array<{ seq: number; command: string; payload?: Record<string, unknown> }>;
  };
  assert.deepEqual(
    toggleSyncBody.commands.map((c) => c.command),
    ["toggle", "toggle"]
  );
  let playbackState: SyncPlaybackState = { isPlaying: false, pendingAutoplay: false };
  const dispatched: string[] = [];
  const nextAppliedSeq = applyPartyRemoteCommands(toggleSyncBody.commands, syncBody.commandSeq, {
    play: () => {
      playbackState = transitionSyncPlaybackState(playbackState, "play").next;
      dispatched.push("play");
    },
    pause: () => {
      playbackState = transitionSyncPlaybackState(playbackState, "pause").next;
      dispatched.push("pause");
    },
    togglePlay: () => {
      if (resolvePlaybackToggleIntent(playbackState) === "pause") {
        playbackState = transitionSyncPlaybackState(playbackState, "pause").next;
        dispatched.push("pause");
      } else {
        playbackState = transitionSyncPlaybackState(playbackState, "play").next;
        dispatched.push("play");
      }
    },
    skip: () => dispatched.push("next"),
    previous: () => dispatched.push("previous"),
    playTrack: (idx) => dispatched.push(`select_track:${idx}`),
    seek: (sec) => dispatched.push(`seek:${sec}`)
  });
  assert.equal(nextAppliedSeq, toggleSyncBody.commands[1]!.seq);
  assert.deepEqual(dispatched, ["play", "pause"]);
  assert.deepEqual(playbackState, { isPlaying: false, pendingAutoplay: false });

  // requestClosePartyPairing against real patchPartyRoute: wrong secret => session_gone, valid => closed + claim blocked.
  const routeSavedSession: SavedTvPartySession = {
    mixId: 42,
    code: routeSession.code,
    formattedCode: formatPartyCode(routeSession.code),
    tvSecret: routeSession.tvSecret,
    pairingOpenUntil: Date.now() + PARTY_PAIRING_WINDOW_MS,
    expiresAt: Date.now() + PARTY_SESSION_TTL_MS
  };
  const reopenForClose = await patchPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-party-tv-secret": routeSession.tvSecret },
      body: JSON.stringify({ action: "reopen_pairing" })
    }),
    paramsCtx
  );
  assert.equal(reopenForClose.status, 200);

  const wrongSecretOutcome = await requestClosePartyPairing(
    { ...routeSavedSession, tvSecret: "wrong-tv-secret" },
    async (input, init) => {
      const url = typeof input === "string" ? `http://localhost${input}` : input.toString();
      return patchPartyRoute(new Request(url, init), paramsCtx);
    }
  );
  assert.equal(wrongSecretOutcome.kind, "session_gone");
  assert.equal(wrongSecretOutcome.clearSession, true);
  assert.equal(wrongSecretOutcome.keepPairingOpen, false);

  const validCloseOutcome = await requestClosePartyPairing(
    routeSavedSession,
    async (input, init) => {
      const url = typeof input === "string" ? `http://localhost${input}` : input.toString();
      return patchPartyRoute(new Request(url, init), paramsCtx);
    }
  );
  assert.equal(validCloseOutcome.kind, "closed");
  assert.equal(validCloseOutcome.keepPairingOpen, false);
  assert.equal(validCloseOutcome.clearSession, false);
  assert.equal(validCloseOutcome.nextSession.pairingOpenUntil, 0);
  assert.equal(validCloseOutcome.warning, "");

  const claimAfterClose = await claimPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/claim`, {
      method: "POST",
      headers: { "x-forwarded-for": "10.0.0.14" }
    }),
    paramsCtx
  );
  assert.equal(claimAfterClose.status, 403);

  // Reconnecting existing phone while pairing is open must NOT auto-dismiss the pairing QR.
  const reopenForReconnect = await patchPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-party-tv-secret": routeSession.tvSecret },
      body: JSON.stringify({ action: "reopen_pairing" })
    }),
    paramsCtx
  );
  assert.equal(reopenForReconnect.status, 200);

  const existingPhoneReconnect = await getPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      headers: { "x-party-token": claimedRoute.remoteToken }
    }),
    paramsCtx
  );
  assert.equal(existingPhoneReconnect.status, 200);

  const syncWhileOpenRes = await tvSyncPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/tv-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-tv-secret": routeSession.tvSecret,
        "x-forwarded-for": "10.0.0.15"
      },
      body: JSON.stringify({ mixId: 42, trackIndex: 1, isPlaying: false })
    }),
    paramsCtx
  );
  assert.equal(syncWhileOpenRes.status, 200);
  const syncWhileOpenBody = (await syncWhileOpenRes.json()) as {
    remoteConnected: boolean;
    pairingOpen: boolean;
    pairingOpenUntil: number;
  };
  assert.equal(syncWhileOpenBody.remoteConnected, true);
  assert.equal(syncWhileOpenBody.pairingOpen, true);
  assert.ok(syncWhileOpenBody.pairingOpenUntil > 0);
  const reconnectUi = resolveTvSyncPairingUi({
    pairingOpen: true,
    wasRemoteConnected: false,
    remoteConnected: syncWhileOpenBody.remoteConnected,
    pairingOpenUntil: syncWhileOpenBody.pairingOpenUntil,
    serverPairingOpen: syncWhileOpenBody.pairingOpen
  });
  assert.equal(reconnectUi.shouldClosePairing, false);
  assert.match(reconnectUi.notice, /pairing is still open/i);

  // Once the server closes pairing, tv-sync confirms closure and allows automatic QR dismissal.
  const closeAfterReconnect = await patchPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-party-tv-secret": routeSession.tvSecret },
      body: JSON.stringify({ action: "close_pairing" })
    }),
    paramsCtx
  );
  assert.equal(closeAfterReconnect.status, 200);

  const syncAfterCloseRes = await tvSyncPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/tv-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-tv-secret": routeSession.tvSecret,
        "x-forwarded-for": "10.0.0.16"
      },
      body: JSON.stringify({ mixId: 42, trackIndex: 1, isPlaying: false })
    }),
    paramsCtx
  );
  assert.equal(syncAfterCloseRes.status, 200);
  const syncAfterCloseBody = (await syncAfterCloseRes.json()) as {
    remoteConnected: boolean;
    pairingOpen: boolean;
    pairingOpenUntil: number;
  };
  assert.equal(syncAfterCloseBody.pairingOpen, false);
  assert.equal(syncAfterCloseBody.pairingOpenUntil, 0);
  const closedUi = resolveTvSyncPairingUi({
    pairingOpen: true,
    wasRemoteConnected: false,
    remoteConnected: syncAfterCloseBody.remoteConnected,
    pairingOpenUntil: syncAfterCloseBody.pairingOpenUntil,
    serverPairingOpen: syncAfterCloseBody.pairingOpen
  });
  assert.equal(closedUi.shouldClosePairing, true);
  assert.equal(closedUi.notice, "Phone remote connected.");

  // Verify expired pairing_open_until normalizes to pairingOpen: false and pairingOpenUntil: 0.
  await patchPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-party-tv-secret": routeSession.tvSecret },
      body: JSON.stringify({ action: "reopen_pairing" })
    }),
    paramsCtx
  );
  const futureNow = Date.now() + PARTY_PAIRING_WINDOW_MS + 1000;
  const expiredSync = await syncPartyTv(
    routeSession.code,
    routeSession.tvSecret,
    { mixId: 42, trackIndex: 1, isPlaying: false, positionSeconds: 0, durationSeconds: 100, sourceKind: "pinata" },
    futureNow
  );
  assert.equal(expiredSync.status, "ok");
  assert.equal(expiredSync.pairingOpen, false);
  assert.equal(expiredSync.pairingOpenUntil, 0);
});

test("resolveTvSyncPairingUi gates automatic QR dismissal on server pairing state", () => {
  const now = 1_700_000_000_000;

  // Existing phone reconnecting while server pairing window is still open keeps QR visible.
  assert.deepEqual(
    resolveTvSyncPairingUi({
      pairingOpen: true,
      wasRemoteConnected: false,
      remoteConnected: true,
      pairingOpenUntil: now + 180_000,
      serverPairingOpen: true,
      now
    }),
    {
      shouldClosePairing: false,
      notice: "Existing phone remote reconnected — pairing is still open."
    }
  );

  // New phone claiming with server-confirmed closure dismisses QR with standard notice.
  assert.deepEqual(
    resolveTvSyncPairingUi({
      pairingOpen: true,
      wasRemoteConnected: false,
      remoteConnected: true,
      pairingOpenUntil: 0,
      serverPairingOpen: false,
      now
    }),
    {
      shouldClosePairing: true,
      notice: "Phone remote connected."
    }
  );

  // serverPairingOpen takes precedence over client clock skew in both directions.
  assert.equal(
    shouldClosePairingAfterSync(true, now + 60_000, now, false),
    true
  );
  assert.equal(
    shouldClosePairingAfterSync(true, now - 60_000, now, true),
    false
  );
  assert.deepEqual(
    resolveTvSyncPairingUi({
      pairingOpen: true,
      wasRemoteConnected: false,
      remoteConnected: true,
      pairingOpenUntil: now - 60_000,
      serverPairingOpen: true,
      now
    }),
    {
      shouldClosePairing: false,
      notice: "Existing phone remote reconnected — pairing is still open."
    }
  );

  // Server-side expiry without remote connection closes QR quietly.
  assert.deepEqual(
    resolveTvSyncPairingUi({
      pairingOpen: true,
      wasRemoteConnected: false,
      remoteConnected: false,
      pairingOpenUntil: 0,
      serverPairingOpen: false,
      now
    }),
    {
      shouldClosePairing: true,
      notice: ""
    }
  );
});

test("resolveClosePairingOutcome and requestClosePartyPairing keep QR open with warning on failures", async () => {
  const session: SavedTvPartySession = {
    mixId: 42,
    code: "ABCDEF",
    formattedCode: "ABC-DEF",
    tvSecret: "tv-secret",
    pairingOpenUntil: 1_700_000_300_000,
    expiresAt: 1_700_003_600_000
  };

  // 200 OK closes pairing cleanly.
  const okOutcome = resolveClosePairingOutcome(session, { ok: true, status: 200 });
  assert.equal(okOutcome.kind, "closed");
  assert.equal(okOutcome.keepPairingOpen, false);
  assert.equal(okOutcome.clearSession, false);
  assert.equal(okOutcome.nextSession.pairingOpenUntil, 0);
  assert.equal(okOutcome.warning, "");

  // 404 and 401 clear the stale local session.
  for (const status of [404, 401]) {
    const goneOutcome = resolveClosePairingOutcome(session, { ok: false, status });
    assert.equal(goneOutcome.kind, "session_gone");
    assert.equal(goneOutcome.keepPairingOpen, false);
    assert.equal(goneOutcome.clearSession, true);
    assert.equal(goneOutcome.nextSession, null);
    assert.equal(goneOutcome.warning, "");
  }

  // 500 with error message keeps QR open, preserves pairingOpenUntil, and warns the user.
  const serverErr = await requestClosePartyPairing(session, async () =>
    Response.json({ error: "Database unavailable" }, { status: 500 })
  );
  assert.equal(serverErr.kind, "failed");
  assert.equal(serverErr.keepPairingOpen, true);
  assert.equal(serverErr.clearSession, false);
  assert.equal(serverErr.nextSession.pairingOpenUntil, session.pairingOpenUntil);
  assert.match(serverErr.warning, /Database unavailable/);
  assert.match(serverErr.warning, /still be active/i);

  // 429 without JSON body keeps QR open with fallback warning.
  const rateLimited = await requestClosePartyPairing(session, async () =>
    new Response("Too Many Requests", { status: 429 })
  );
  assert.equal(rateLimited.kind, "failed");
  assert.equal(rateLimited.keepPairingOpen, true);
  assert.equal(rateLimited.clearSession, false);
  assert.equal(rateLimited.nextSession.pairingOpenUntil, session.pairingOpenUntil);
  assert.match(rateLimited.warning, /still be active/i);

  // Network error keeps QR open with network warning.
  const netErr = await requestClosePartyPairing(session, async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.equal(netErr.kind, "failed");
  assert.equal(netErr.keepPairingOpen, true);
  assert.equal(netErr.clearSession, false);
  assert.equal(netErr.nextSession.pairingOpenUntil, session.pairingOpenUntil);
  assert.match(netErr.warning, /reach the server/i);
  assert.match(netErr.warning, /still be active/i);
});


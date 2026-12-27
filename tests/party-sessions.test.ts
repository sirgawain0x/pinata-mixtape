import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { getSqliteDatabase } from "../lib/db";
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
import { GET as getPartyRoute } from "../app/api/party/[code]/route";
import { POST as claimPartyRoute } from "../app/api/party/[code]/claim/route";
import { POST as commandPartyRoute } from "../app/api/party/[code]/command/route";
import { POST as tvSyncPartyRoute } from "../app/api/party/[code]/tv-sync/route";
import { sqlRun } from "../lib/sql-bridge";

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
    partyTvSyncSchema.safeParse({ trackIndex: 0, isPlaying: true, positionSeconds: 12 }).success,
    true
  );
  assert.equal(partyTvSyncSchema.safeParse({ trackIndex: -1, isPlaying: true }).success, false);
  assert.equal(partyManageSchema.safeParse({ action: "revoke_remotes" }).success, true);
  assert.equal(partyManageSchema.safeParse({ action: "delete_all" }).success, false);
});

test("party session DB lifecycle: create, claim, command, sync, manage, expire", async (t) => {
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

  await sqlRun(`INSERT INTO mixes (id, title, is_public) VALUES (42, 'Party Mix', 1), (43, 'Secret Mix', 0)`);

  const baseNow = 1_700_000_000_000;
  const created = await createPartySession(42, baseNow);
  assert.equal(created.code.length, 6);
  assert.equal(created.formattedCode, formatPartyCode(created.code));
  assert.ok(created.tvSecret.length > 20);
  assert.ok(created.remoteToken.length > 20);
  assert.equal(created.pairingOpenUntil, baseNow + PARTY_PAIRING_WINDOW_MS);

  const loaded = await getPartySession(created.code, baseNow + 1000);
  assert.ok(loaded);
  assert.equal(authorizePartyTv(loaded, created.tvSecret), true);
  assert.equal(authorizePartyTv(loaded, "bad-secret"), false);
  assert.equal(authorizePartyRemote(loaded, created.remoteToken), true);
  assert.equal(authorizePartyRemote(loaded, "bad-token"), false);
  assert.equal(toPartyPublicState(loaded, baseNow + 1000).remoteConnected, false);

  // touchPartyRemote flips remoteConnected to true immediately.
  await touchPartyRemote(created.code, baseNow + 1500);
  const touched = await getPartySession(created.code, baseNow + 1500);
  assert.ok(touched);
  assert.equal(toPartyPublicState(touched, baseNow + 1600).remoteConnected, true);

  // Claim succeeds once and closes pairing window.
  const claimed = await claimPartyRemote(created.code, baseNow + 2000);
  assert.equal(claimed.status, "ok");
  assert.equal(claimed.mixId, 42);
  assert.ok(claimed.remoteToken);
  assert.equal(claimed.state.pairingOpenUntil, 0);

  const secondClaim = await claimPartyRemote(created.code, baseNow + 2500);
  assert.equal(secondClaim.status, "pairing_closed");

  // Ping updates heartbeat without bumping commandSeq.
  const ping = await sendPartyCommand(created.code, claimed.remoteToken, { command: "ping" }, baseNow + 3000);
  assert.equal(ping.status, "ok");
  assert.equal(ping.state.commandSeq, 0);
  assert.equal(ping.state.remoteConnected, true);

  // Unauthorized command is rejected.
  const badCmd = await sendPartyCommand(created.code, "wrong-token", { command: "next" }, baseNow + 3100);
  assert.equal(badCmd.status, "unauthorized");

  // Valid command bumps commandSeq.
  const cmd = await sendPartyCommand(
    created.code,
    claimed.remoteToken,
    { command: "select_track", trackIndex: 3 },
    baseNow + 3200
  );
  assert.equal(cmd.status, "ok");
  assert.equal(cmd.state.commandSeq, 1);
  assert.equal(cmd.state.lastCommand, "select_track");
  assert.deepEqual(cmd.state.lastCommandPayload, { trackIndex: 3 });

  // TV sync returns commandSeq and updates playback telemetry.
  const badSync = await syncPartyTv(
    created.code,
    "wrong-tv-secret",
    { trackIndex: 3, isPlaying: true, positionSeconds: 10, durationSeconds: 200, sourceKind: "pinata" },
    baseNow + 3300
  );
  assert.equal(badSync.status, "unauthorized");

  const sync = await syncPartyTv(
    created.code,
    created.tvSecret,
    { trackIndex: 3, isPlaying: true, positionSeconds: 10, durationSeconds: 200, sourceKind: "pinata" },
    baseNow + 3300
  );
  assert.equal(sync.status, "ok");
  assert.equal(sync.commandSeq, 1);
  assert.equal(sync.lastCommand, "select_track");
  assert.equal(sync.remoteConnected, true);

  // Reopen pairing allows a new claim.
  const reopen = await managePartySession(created.code, created.tvSecret, "reopen_pairing", baseNow + 4000);
  assert.equal(reopen.status, "ok");
  const thirdClaim = await claimPartyRemote(created.code, baseNow + 4100);
  assert.equal(thirdClaim.status, "ok");

  // Revoking remotes invalidates old tokens and returns a fresh QR remoteToken.
  const revoke = await managePartySession(created.code, created.tvSecret, "revoke_remotes", baseNow + 5000);
  assert.equal(revoke.status, "ok");
  assert.ok("remoteToken" in revoke && revoke.remoteToken);
  const afterRevoke = await sendPartyCommand(
    created.code,
    claimed.remoteToken,
    { command: "pause" },
    baseNow + 5100
  );
  assert.equal(afterRevoke.status, "unauthorized");

  // Expiration removes the session.
  const expired = await getPartySession(created.code, baseNow + PARTY_SESSION_TTL_MS + 1);
  assert.equal(expired, null);

  // End deletes an active session.
  const created2 = await createPartySession(42, baseNow + 6000);
  const ended = await managePartySession(created2.code, created2.tvSecret, "end", baseNow + 6100);
  assert.equal(ended.status, "ok");
  assert.equal(await getPartySession(created2.code, baseNow + 6200), null);

  // Route handler integration assertions (Cache-Control: no-store, auth checks, heartbeat)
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
    tvSecret: string;
    remoteToken: string;
  };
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

  // Claim succeeds once (200), second claim returns 403.
  const claimRes1 = await claimPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/claim`, {
      method: "POST",
      headers: { "x-forwarded-for": "10.0.0.4" }
    }),
    paramsCtx
  );
  assert.equal(claimRes1.status, 200);
  assert.equal(claimRes1.headers.get("cache-control"), "no-store");
  const claimedRoute = (await claimRes1.json()) as { remoteToken: string };

  const claimRes2 = await claimPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/claim`, {
      method: "POST",
      headers: { "x-forwarded-for": "10.0.0.5" }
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

  // Command + tv-sync round-trip increments commandSeq.
  const cmdRes = await commandPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/command`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-token": claimedRoute.remoteToken,
        "x-forwarded-for": "10.0.0.6"
      },
      body: JSON.stringify({ command: "next" })
    }),
    paramsCtx
  );
  assert.equal(cmdRes.status, 200);
  assert.equal(cmdRes.headers.get("cache-control"), "no-store");

  const syncRes = await tvSyncPartyRoute(
    new Request(`http://localhost/app/api/party/${routeSession.code}/tv-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-party-tv-secret": routeSession.tvSecret,
        "x-forwarded-for": "10.0.0.7"
      },
      body: JSON.stringify({ trackIndex: 1, isPlaying: true, positionSeconds: 5, durationSeconds: 180 })
    }),
    paramsCtx
  );
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.headers.get("cache-control"), "no-store");
  const syncBody = (await syncRes.json()) as { commandSeq: number; lastCommand: string; remoteConnected: boolean };
  assert.equal(syncBody.commandSeq, 1);
  assert.equal(syncBody.lastCommand, "next");
  assert.equal(syncBody.remoteConnected, true);
});

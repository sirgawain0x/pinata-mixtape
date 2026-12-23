/**
 * Remap an existing Mixtape creator row from an old Privy embedded wallet
 * address to the unified Creative Platform (Creative TV) Privy wallet address.
 *
 * Usage:
 *   TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... npx tsx scripts/remap-creator-wallet.ts --from 0xOld --to 0xNew
 *   TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... npx tsx scripts/remap-creator-wallet.ts --from 0xOld --to 0xNew --apply
 */
import { getAddress, isAddress } from "viem";
import { dbReady } from "../lib/db";
import { sqlAll, sqlGet, sqlRun } from "../lib/sql-bridge";

function readArg(flag: string): string {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? (process.argv[idx + 1] ?? "").trim() : "";
}

async function main() {
  const fromRaw = readArg("--from");
  const toRaw = readArg("--to");
  const apply = process.argv.includes("--apply");

  if (!isAddress(fromRaw) || !isAddress(toRaw)) {
    throw new Error("Provide valid Ethereum addresses with --from 0x... and --to 0x...");
  }

  const from = getAddress(fromRaw);
  const to = getAddress(toRaw);
  if (from.toLowerCase() === to.toLowerCase()) {
    throw new Error("--from and --to must be different addresses.");
  }

  await dbReady();
  const source = await sqlGet<{ id: number; wallet_address: string; display_name: string }>(
    "SELECT id, wallet_address, display_name FROM creators WHERE LOWER(wallet_address) = LOWER(?)",
    [from]
  );
  if (!source) {
    throw new Error(`No creator found with wallet ${from}`);
  }

  const target = await sqlGet<{ id: number; wallet_address: string; display_name: string }>(
    "SELECT id, wallet_address, display_name FROM creators WHERE LOWER(wallet_address) = LOWER(?)",
    [to]
  );

  const mixes = await sqlAll<{ id: number; title: string }>(
    "SELECT id, title FROM mixes WHERE creator_id = ?",
    [source.id]
  );

  console.log(`[remap-creator-wallet] Source creator #${source.id} (${source.display_name || "unnamed"}) ${source.wallet_address}`);
  console.log(`[remap-creator-wallet] Mixes owned: ${mixes.length}`);
  for (const m of mixes) console.log(`  - id=${m.id} ${JSON.stringify(m.title)}`);
  if (target) {
    console.log(`[remap-creator-wallet] Existing target creator #${target.id} (${target.display_name || "unnamed"}) ${target.wallet_address} — mixes/stations will be reassigned to #${target.id}.`);
  }

  if (!apply) {
    console.log("[remap-creator-wallet] Dry run complete. Re-run with --apply to commit changes.");
    return;
  }

  if (target) {
    await sqlRun("UPDATE mixes SET creator_id = ? WHERE creator_id = ?", [target.id, source.id]);
    await sqlRun("UPDATE stations SET creator_id = ? WHERE creator_id = ?", [target.id, source.id]);
    console.log(`[remap-creator-wallet] Reassigned mixes and stations from creator #${source.id} to #${target.id}.`);
  } else {
    await sqlRun("UPDATE creators SET wallet_address = ? WHERE id = ?", [to, source.id]);
    console.log(`[remap-creator-wallet] Updated creator #${source.id} wallet_address to ${to}.`);
  }
}

main().catch((error) => {
  console.error("[remap-creator-wallet] Error:", error instanceof Error ? error.message : error);
  process.exit(1);
});

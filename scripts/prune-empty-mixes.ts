/**
 * Prune mixes (playlists) that have zero tracks.
 *
 * Usage:
 *   npx tsx scripts/prune-empty-mixes.ts
 *   npx tsx scripts/prune-empty-mixes.ts --apply
 *   npx tsx scripts/prune-empty-mixes.ts --remote-url https://mixtape.creativeplatform.xyz [--apply]
 *
 * Modes:
 *   - Direct DB (default): uses Turso when TURSO_DATABASE_URL + TURSO_AUTH_TOKEN
 *     are set, otherwise local SQLite at workspace/data/mixtapes.db.
 *   - Remote API (--remote-url): lists via GET /app/api/mixes?limit=100 and
 *     deletes via DELETE /app/api/mixes/:id using MIXTAPE_WRITE_TOKEN.
 */
import { dbReady } from "../lib/db";
import { deleteMix, type Mix } from "../lib/mixtapes";
import { sqlAll } from "../lib/sql-bridge";

type EmptyMixSummary = {
  id: number;
  slug: string | null;
  title: string;
  isPublic: boolean;
  creatorId: number | null;
  trackCount: number;
};

function parseArgs(argv: string[]) {
  const apply = argv.includes("--apply");
  const remoteIdx = argv.indexOf("--remote-url");
  const remoteUrl = remoteIdx >= 0 ? argv[remoteIdx + 1]?.trim().replace(/\/+$/, "") : "";
  return { apply, remoteUrl };
}

function legacyTrackCount(raw: string | null): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

async function runDirectDb(apply: boolean) {
  await dbReady();
  const rows = await sqlAll<{
    id: number;
    slug: string | null;
    title: string;
    is_public: number;
    creator_id: number | null;
    tracks: string | null;
    song_count: number;
  }>(
    `SELECT m.id, m.slug, m.title, m.is_public, m.creator_id, m.tracks,
            COUNT(ms.song_id) AS song_count
       FROM mixes m
       LEFT JOIN mix_songs ms ON ms.mix_id = m.id
      GROUP BY m.id
      ORDER BY m.id DESC`
  );

  const empty: EmptyMixSummary[] = rows
    .filter((row) => Number(row.song_count) === 0 && legacyTrackCount(row.tracks) === 0)
    .map((row) => ({
      id: row.id,
      slug: row.slug,
      title: row.title,
      isPublic: Boolean(row.is_public),
      creatorId: row.creator_id,
      trackCount: 0,
    }));

  const source = process.env.TURSO_DATABASE_URL ? "Turso/libSQL" : "local SQLite";
  console.log(`[prune-empty-mixes] Source: ${source} (${rows.length} total mixes, ${empty.length} empty)`);

  if (empty.length === 0) {
    console.log("[prune-empty-mixes] No empty mixes found.");
    return;
  }

  for (const mix of empty) {
    console.log(
      `  - id=${mix.id} slug=${mix.slug ?? "(none)"} title=${JSON.stringify(mix.title)} isPublic=${mix.isPublic} creatorId=${mix.creatorId ?? "null"}`
    );
  }

  if (!apply) {
    console.log("[prune-empty-mixes] Dry run complete. Re-run with --apply to delete these mixes.");
    return;
  }

  let deleted = 0;
  for (const mix of empty) {
    const ok = await deleteMix(mix.id);
    if (ok) {
      deleted += 1;
      console.log(`  [deleted] id=${mix.id} ${JSON.stringify(mix.title)}`);
    } else {
      console.warn(`  [skipped] id=${mix.id} not found`);
    }
  }
  console.log(`[prune-empty-mixes] Deleted ${deleted}/${empty.length} empty mixes.`);
}

async function runRemote(remoteUrl: string, apply: boolean) {
  const listRes = await fetch(`${remoteUrl}/app/api/mixes?limit=100`);
  if (!listRes.ok) {
    throw new Error(`Failed to fetch mixes from ${remoteUrl}: HTTP ${listRes.status}`);
  }
  const data = (await listRes.json()) as { mixes?: Mix[] } | Mix[];
  const mixes = Array.isArray(data) ? data : data.mixes ?? [];
  const empty = mixes.filter((mix) => (mix.tracks?.length ?? 0) === 0);

  console.log(`[prune-empty-mixes] Remote: ${remoteUrl} (${mixes.length} mixes fetched, ${empty.length} empty)`);

  if (empty.length === 0) {
    console.log("[prune-empty-mixes] No empty mixes found.");
    return;
  }

  for (const mix of empty) {
    console.log(
      `  - id=${mix.id} slug=${mix.slug ?? "(none)"} title=${JSON.stringify(mix.title)} isPublic=${mix.isPublic} creatorId=${mix.creatorId ?? "null"}`
    );
  }

  if (!apply) {
    console.log("[prune-empty-mixes] Dry run complete. Re-run with --apply and MIXTAPE_WRITE_TOKEN to delete these mixes.");
    return;
  }

  const token = process.env.MIXTAPE_WRITE_TOKEN?.trim();
  if (!token) {
    throw new Error("MIXTAPE_WRITE_TOKEN is required for --remote-url --apply.");
  }

  let deleted = 0;
  for (const mix of empty) {
    const res = await fetch(`${remoteUrl}/app/api/mixes/${mix.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      deleted += 1;
      console.log(`  [deleted] id=${mix.id} ${JSON.stringify(mix.title)}`);
    } else {
      const body = await res.text().catch(() => "");
      console.error(`  [failed] id=${mix.id} HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
  }
  console.log(`[prune-empty-mixes] Deleted ${deleted}/${empty.length} empty mixes.`);
}

async function main() {
  const { apply, remoteUrl } = parseArgs(process.argv.slice(2));
  if (remoteUrl) {
    await runRemote(remoteUrl, apply);
  } else {
    await runDirectDb(apply);
  }
}

main().catch((error) => {
  console.error("[prune-empty-mixes] Error:", error instanceof Error ? error.message : error);
  process.exit(1);
});

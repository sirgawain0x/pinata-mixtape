import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Client, ResultSet } from "@libsql/client";
import { isTransientLibsqlError } from "../lib/db";
import { bootstrapLibsql, SCHEMA_BOOTSTRAP_VERSION } from "../lib/schema-bootstrap";

function emptyResult(columns: string[] = [], rows: Record<string, unknown>[] = []): ResultSet {
  return {
    columns,
    columnTypes: columns.map(() => ""),
    rows: rows as unknown as ResultSet["rows"],
    rowsAffected: 0,
    lastInsertRowid: undefined,
    toJSON() {
      return {};
    }
  };
}

describe("libsql resilience and schema bootstrap fast-path", () => {
  it("classifies transient transport errors without matching SQL constraint errors", () => {
    const timeoutCause = Object.assign(new Error("write ETIMEDOUT"), { code: "ETIMEDOUT" });
    assert.equal(
      isTransientLibsqlError(new TypeError("fetch failed", { cause: timeoutCause })),
      true
    );
    assert.equal(
      isTransientLibsqlError(Object.assign(new Error("read error"), { code: "ECONNRESET" })),
      true
    );
    assert.equal(
      isTransientLibsqlError(Object.assign(new Error("closed"), { code: "UND_ERR_SOCKET" })),
      true
    );
    assert.equal(
      isTransientLibsqlError(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed: mixes.slug")),
      false
    );
    assert.equal(isTransientLibsqlError(new Error("no such table: _schema_meta")), false);
  });

  it("fast-paths bootstrapLibsql with a single read when bootstrap_version matches", async () => {
    const executed: string[] = [];
    let executeMultipleCalls = 0;

    const client = {
      async execute(stmt: string | { sql: string }) {
        const sql = typeof stmt === "string" ? stmt : stmt.sql;
        executed.push(sql);
        return emptyResult(["value"], [{ value: SCHEMA_BOOTSTRAP_VERSION }]);
      },
      async executeMultiple() {
        executeMultipleCalls += 1;
      }
    } as unknown as Client;

    await bootstrapLibsql(client);
    assert.equal(executed.length, 1);
    assert.match(executed[0]!, /_schema_meta/);
    assert.equal(executeMultipleCalls, 0);
  });

  it("skips already-existing columns via PRAGMA table_info and writes SCHEMA_BOOTSTRAP_VERSION", async () => {
    const executed: Array<{ sql: string; args?: unknown[] }> = [];
    let executeMultipleCalls = 0;

    const tableCols: Record<string, string[]> = {
      mixes: ["creators", "genre", "source_url", "cover_url", "is_public", "slug", "published_at", "creator_id"],
      songs: [
        "musicbrainz_id",
        "youtube_url",
        "embed_source_kind",
        "embed_iframe_url",
        "release_date",
        "album_title",
        "audio_cid",
        "audio_url",
        "duration_seconds",
        "is_curated",
        "creative_tv_url",
        "creative_tv_post_id",
        "livepeer_playback_id"
      ],
      mix_moments: ["segment_id"],
      creators: [], // Simulate missing metoken_address only.
      mixtape_cover_quotes: [
        "submitted_prompt",
        "submitted_title",
        "reservation_released_at",
        "reservation_release_reason"
      ]
    };

    const client = {
      async execute(stmt: string | { sql: string; args?: unknown[] }) {
        const sql = typeof stmt === "string" ? stmt : stmt.sql;
        const args = typeof stmt === "string" ? undefined : stmt.args;
        executed.push({ sql, args });

        if (sql.includes("SELECT value FROM _schema_meta")) {
          throw new Error("SQLITE_ERROR: no such table: _schema_meta");
        }
        const pragmaMatch = sql.match(/^PRAGMA table_info\((\w+)\)$/);
        if (pragmaMatch) {
          const cols = tableCols[pragmaMatch[1]!] ?? [];
          return emptyResult(
            ["cid", "name"],
            cols.map((name, cid) => ({ cid, name }))
          );
        }
        if (sql.includes("sqlite_master")) {
          return emptyResult(["sql"], [{ sql: "CREATE TABLE voice_clones (id INT, UNIQUE(creator_id, provider, external_voice_id))" }]);
        }
        return emptyResult();
      },
      async executeMultiple() {
        executeMultipleCalls += 1;
      }
    } as unknown as Client;

    await bootstrapLibsql(client);

    const alters = executed.filter((e) => e.sql.startsWith("ALTER TABLE"));
    assert.equal(alters.length, 1);
    assert.equal(alters[0]!.sql, "ALTER TABLE creators ADD COLUMN metoken_address TEXT");
    assert.equal(executeMultipleCalls, 2); // schema DDL + backfill

    const versionWrite = executed.find((e) => e.sql.includes("INSERT OR REPLACE INTO _schema_meta"));
    assert.ok(versionWrite);
    assert.deepEqual(versionWrite.args, ["bootstrap_version", SCHEMA_BOOTSTRAP_VERSION]);
  });

  it("upgrades early v3 databases lacking reservation columns to v4", async () => {
    assert.equal(SCHEMA_BOOTSTRAP_VERSION, "2026-12-31-v4-cover-reservation");
    const executed: Array<{ sql: string; args?: unknown[] }> = [];
    let executeMultipleCalls = 0;

    const tableCols: Record<string, string[]> = {
      mixes: ["creators", "genre", "source_url", "cover_url", "is_public", "slug", "published_at", "creator_id"],
      songs: [
        "musicbrainz_id",
        "youtube_url",
        "embed_source_kind",
        "embed_iframe_url",
        "release_date",
        "album_title",
        "audio_cid",
        "audio_url",
        "duration_seconds",
        "is_curated",
        "creative_tv_url",
        "creative_tv_post_id",
        "livepeer_playback_id"
      ],
      mix_moments: ["segment_id"],
      creators: ["metoken_address"],
      mixtape_cover_quotes: ["submitted_prompt", "submitted_title"]
    };

    const client = {
      async execute(stmt: string | { sql: string; args?: unknown[] }) {
        const sql = typeof stmt === "string" ? stmt : stmt.sql;
        const args = typeof stmt === "string" ? undefined : stmt.args;
        executed.push({ sql, args });

        if (sql.includes("SELECT value FROM _schema_meta")) {
          return emptyResult(["value"], [{ value: "2026-12-30-v3-cover-pilot" }]);
        }
        const pragmaMatch = sql.match(/^PRAGMA table_info\((\w+)\)$/);
        if (pragmaMatch) {
          const cols = tableCols[pragmaMatch[1]!] ?? [];
          return emptyResult(
            ["cid", "name"],
            cols.map((name, cid) => ({ cid, name }))
          );
        }
        if (sql.includes("sqlite_master")) {
          return emptyResult(["sql"], [{ sql: "CREATE TABLE voice_clones (id INT, UNIQUE(creator_id, provider, external_voice_id))" }]);
        }
        return emptyResult();
      },
      async executeMultiple() {
        executeMultipleCalls += 1;
      }
    } as unknown as Client;

    await bootstrapLibsql(client);

    const alters = executed.filter((e) => e.sql.startsWith("ALTER TABLE")).map((e) => e.sql);
    assert.deepEqual(alters, [
      "ALTER TABLE mixtape_cover_quotes ADD COLUMN reservation_released_at INTEGER",
      "ALTER TABLE mixtape_cover_quotes ADD COLUMN reservation_release_reason TEXT"
    ]);
    assert.equal(executeMultipleCalls, 2);

    const versionWrite = executed.find((e) => e.sql.includes("INSERT OR REPLACE INTO _schema_meta"));
    assert.ok(versionWrite);
    assert.deepEqual(versionWrite.args, ["bootstrap_version", "2026-12-31-v4-cover-reservation"]);
  });

  it("rethrows transient ETIMEDOUT errors on the fast-path check instead of swallowing them", async () => {
    const timeoutCause = Object.assign(new Error("write ETIMEDOUT"), { code: "ETIMEDOUT" });
    const client = {
      async execute() {
        throw new TypeError("fetch failed", { cause: timeoutCause });
      },
      async executeMultiple() {
        throw new Error("should not be called");
      }
    } as unknown as Client;

    await assert.rejects(
      () => bootstrapLibsql(client),
      (err: unknown) => isTransientLibsqlError(err)
    );
  });
});

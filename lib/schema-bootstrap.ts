/**
 * One-time schema + migrations shared by local better-sqlite3 and remote Turso/libSQL.
 */
import type { Client, ResultSet } from "@libsql/client";
import { isTransientLibsqlError, type SqliteDb } from "./db";

export const SCHEMA_BOOTSTRAP_VERSION = "2026-12-31-v4-cover-reservation";

const SCHEMA_META_DDL = `
  CREATE TABLE IF NOT EXISTS _schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

// Replace known search placeholders with verified recording links.
const RECORDING_LINK_BACKFILL = `
  UPDATE songs
  SET youtube_url = CASE
    WHEN title = 'Music Sounds Better With You' AND artist = 'Stardust'
      THEN 'https://www.youtube.com/watch?v=FQlAEiCb8m0'
    WHEN title = 'Teardrop' AND artist = 'Massive Attack'
      THEN 'https://www.youtube.com/watch?v=u7K72X4eo_s'
    WHEN title = 'Praise You' AND artist = 'Fatboy Slim'
      THEN 'https://www.youtube.com/watch?v=ruAi4VBoBSM'
  END
  WHERE COALESCE(TRIM(youtube_url), '') = ''
    AND COALESCE(embed_source_kind, 'youtube') = 'youtube'
    AND COALESCE(TRIM(audio_cid), '') = ''
    AND COALESCE(TRIM(audio_url), '') = ''
    AND COALESCE(TRIM(livepeer_playback_id), '') = ''
    AND listen_url IN (
      'https://www.youtube.com/results?search_query=Music+Sounds+Better+With+You+Stardust',
      'https://www.youtube.com/results?search_query=Teardrop+Massive+Attack',
      'https://www.youtube.com/results?search_query=Praise+You+Fatboy+Slim'
    )
    AND ((title = 'Music Sounds Better With You' AND artist = 'Stardust')
      OR (title = 'Teardrop' AND artist = 'Massive Attack')
      OR (title = 'Praise You' AND artist = 'Fatboy Slim'))
    AND EXISTS (
      SELECT 1 FROM mix_songs
      JOIN mixes ON mixes.id = mix_songs.mix_id
      WHERE mix_songs.song_id = songs.id
        AND mixes.title = 'Neon Rooftop Warm-Up'
        AND mixes.creator_id IS NULL
    );

  UPDATE songs
  SET listen_url = CASE title
    WHEN 'Try' THEN 'https://soundcloud.com/mickeyshiloh/try-prod-by-g2'
    WHEN 'Chemical, Chemical' THEN 'https://www.youtube.com/watch?v=yKfpOu0YoKY'
    WHEN 'Crank Dat' THEN 'https://www.youtube.com/watch?v=u_35RPTEhfQ'
  END
  WHERE (
    (title = 'Try' AND artist = 'Mickey Shiloh'
      AND listen_url = 'https://www.youtube.com/results?search_query=Try%20Mickey%20Shiloh')
    OR (title = 'Chemical, Chemical' AND artist = 'Pretty Girls Make Graves'
      AND listen_url = 'https://www.youtube.com/results?search_query=Chemical%2C%20Chemical%20Pretty%20Girls%20Make%20Graves')
    OR (title = 'Crank Dat' AND artist = 'Key! ft. Redd Smash'
      AND listen_url = 'https://www.youtube.com/results?search_query=Crank%20Dat%20Key!%20ft.%20Redd%20Smash')
  )
    AND COALESCE(embed_source_kind, 'youtube') = 'youtube'
    AND COALESCE(TRIM(youtube_url), '') = ''
    AND COALESCE(TRIM(embed_iframe_url), '') = ''
    AND COALESCE(TRIM(creative_tv_url), '') = ''
    AND COALESCE(TRIM(audio_url), '') = ''
    AND COALESCE(TRIM(audio_cid), '') = ''
    AND COALESCE(TRIM(livepeer_playback_id), '') = '';
`;

export const MIX_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS mixes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    vibe TEXT,
    use_case TEXT,
    duration TEXT,
    dj_persona TEXT,
    cover_theme TEXT,
    share_note TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    tracks TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS songs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    musicbrainz_id TEXT,
    release_year TEXT,
    duration TEXT,
    bpm TEXT,
    energy TEXT,
    mood_tags TEXT NOT NULL DEFAULT '[]',
    scene_tags TEXT NOT NULL DEFAULT '[]',
    notes TEXT,
    musicbrainz_url TEXT,
    youtube_url TEXT,
    listen_url TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS mix_songs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mix_id INTEGER NOT NULL,
    song_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    UNIQUE(mix_id, position),
    FOREIGN KEY(mix_id) REFERENCES mixes(id) ON DELETE CASCADE,
    FOREIGN KEY(song_id) REFERENCES songs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS mix_moments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT,
    kind TEXT NOT NULL DEFAULT 'note',
    mix_id INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(mix_id) REFERENCES mixes(id) ON DELETE SET NULL
  );

  CREATE INDEX IF NOT EXISTS idx_mix_songs_mix_position ON mix_songs(mix_id, position);
  CREATE INDEX IF NOT EXISTS idx_mix_songs_song ON mix_songs(song_id);

  CREATE TABLE IF NOT EXISTS mix_dj_hosted (
    mix_id INTEGER PRIMARY KEY,
    manifest_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(mix_id) REFERENCES mixes(id) ON DELETE CASCADE
  );
`;

export const STATION_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS creator_lens_challenges (
    creator_id INTEGER PRIMARY KEY,
    message TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY(creator_id) REFERENCES creators(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS creator_lens_accounts (
    creator_id INTEGER PRIMARY KEY,
    account TEXT NOT NULL,
    FOREIGN KEY(creator_id) REFERENCES creators(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS creators (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wallet_address TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT,
    avatar_url TEXT,
    bio TEXT,
    tts_provider TEXT,
    tts_voice_id TEXT,
    metoken_address TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS playlist_ai_orders (
    id TEXT PRIMARY KEY,
    creator_id INTEGER NOT NULL REFERENCES creators(id),
    treasury TEXT NOT NULL,
    amount TEXT NOT NULL,
    start_block INTEGER NOT NULL,
    expires INTEGER NOT NULL,
    tx TEXT UNIQUE,
    lease TEXT,
    reserved_until INTEGER,
    spent INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS ai_orders_creator ON playlist_ai_orders(creator_id, spent);

  CREATE TABLE IF NOT EXISTS playlist_ai_usage (
    creator_id INTEGER PRIMARY KEY REFERENCES creators(id) ON DELETE CASCADE,
    used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
    member INTEGER NOT NULL DEFAULT 0 CHECK (member IN (0, 1))
  );

  CREATE TABLE IF NOT EXISTS stations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    creator_id INTEGER NOT NULL,
    handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    tagline TEXT,
    cover_url TEXT,
    seed_mix_id INTEGER,
    is_public INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(creator_id) REFERENCES creators(id) ON DELETE CASCADE,
    FOREIGN KEY(seed_mix_id) REFERENCES mixes(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS podcast_feeds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    station_id INTEGER NOT NULL,
    feed_url TEXT NOT NULL,
    title TEXT,
    last_refreshed_at TEXT,
    UNIQUE(station_id, feed_url),
    FOREIGN KEY(station_id) REFERENCES stations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS podcast_episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_id INTEGER NOT NULL,
    guid TEXT NOT NULL,
    title TEXT,
    audio_url TEXT NOT NULL,
    published_at TEXT,
    duration_seconds INTEGER,
    UNIQUE(feed_id, guid),
    FOREIGN KEY(feed_id) REFERENCES podcast_feeds(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    station_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('music','voice','upload','text','podcast')),
    title TEXT,
    body TEXT,
    song_id INTEGER,
    audio_cid TEXT,
    audio_url TEXT,
    duration_seconds INTEGER,
    podcast_episode_id INTEGER,
    tts_voice TEXT,
    tts_provider TEXT,
    published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(station_id) REFERENCES stations(id) ON DELETE CASCADE,
    FOREIGN KEY(song_id) REFERENCES songs(id) ON DELETE SET NULL,
    FOREIGN KEY(podcast_episode_id) REFERENCES podcast_episodes(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_segments_station_pos ON segments(station_id, position);

  CREATE TABLE IF NOT EXISTS voice_clones (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    creator_id INTEGER NOT NULL,
    provider TEXT NOT NULL,
    external_voice_id TEXT NOT NULL,
    display_name TEXT,
    source_cid TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(creator_id, provider, external_voice_id),
    FOREIGN KEY(creator_id) REFERENCES creators(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS siwe_nonces (
    nonce TEXT PRIMARY KEY,
    issued_at INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    creator_id INTEGER NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY(creator_id) REFERENCES creators(id) ON DELETE CASCADE
  );
`;

export const VOICE_CLONE_MIGRATION_DDL = `
    CREATE TABLE IF NOT EXISTS voice_clones_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      creator_id INTEGER NOT NULL,
      provider TEXT NOT NULL,
      external_voice_id TEXT NOT NULL,
      display_name TEXT,
      source_cid TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(creator_id, provider, external_voice_id),
      FOREIGN KEY(creator_id) REFERENCES creators(id) ON DELETE CASCADE
    );
    INSERT OR IGNORE INTO voice_clones_new
      (id, creator_id, provider, external_voice_id, display_name, source_cid, status, created_at)
    SELECT id, creator_id, provider, external_voice_id, display_name, source_cid, status, created_at
    FROM voice_clones;
    DROP TABLE voice_clones;
    ALTER TABLE voice_clones_new RENAME TO voice_clones;
`;

function voiceClonesNeedsProviderUniqueMigrationSql(dbLike: Pick<SqliteDb, "prepare">): boolean {
  const row = dbLike
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'voice_clones'`)
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  return sql.includes("UNIQUE(provider, external_voice_id)") && !sql.includes("UNIQUE(creator_id,");
}

const PLAYLIST_DRAFT_PAYMENTS_DDL = `
  CREATE TABLE IF NOT EXISTS playlist_draft_payments (
    id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    authorization_id TEXT NOT NULL UNIQUE,
    proof_hash TEXT NOT NULL,
    payer TEXT NOT NULL,
    requirements TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('generating', 'declined', 'ready', 'settling', 'paid')),
    lease_until INTEGER NOT NULL,
    lease_token TEXT NOT NULL,
    draft TEXT,
    settlement TEXT,
    settlement_block TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`;

const PARTY_SESSIONS_DDL = `
  CREATE TABLE IF NOT EXISTS party_sessions (
    code TEXT PRIMARY KEY,
    mix_id INTEGER NOT NULL,
    tv_secret_hash TEXT NOT NULL,
    remote_token_hashes TEXT NOT NULL DEFAULT '[]',
    pairing_open_until INTEGER NOT NULL DEFAULT 0,
    command_seq INTEGER NOT NULL DEFAULT 0,
    last_command TEXT NOT NULL DEFAULT '',
    last_command_payload TEXT NOT NULL DEFAULT '{}',
    tv_track_index INTEGER NOT NULL DEFAULT 0,
    tv_is_playing INTEGER NOT NULL DEFAULT 0,
    tv_position_seconds REAL NOT NULL DEFAULT 0,
    tv_duration_seconds REAL NOT NULL DEFAULT 0,
    tv_source_kind TEXT NOT NULL DEFAULT '',
    tv_heartbeat_at INTEGER NOT NULL DEFAULT 0,
    remote_connected_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    FOREIGN KEY(mix_id) REFERENCES mixes(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_party_sessions_expires ON party_sessions(expires_at);
  CREATE TABLE IF NOT EXISTS party_commands (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_code TEXT NOT NULL,
    command TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    FOREIGN KEY(session_code) REFERENCES party_sessions(code) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_party_commands_session_seq
    ON party_commands(session_code, seq);
`;

export const MIXTAPE_COVER_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS paid_tx_receipts (
    chain_id       INTEGER NOT NULL,
    tx_hash        TEXT NOT NULL COLLATE NOCASE,
    log_index      INTEGER NOT NULL,
    feature        TEXT NOT NULL,
    reference_id   TEXT NOT NULL,
    wallet_address TEXT NOT NULL COLLATE NOCASE,
    token_address  TEXT NOT NULL COLLATE NOCASE,
    amount_wei     TEXT NOT NULL,
    block_number   INTEGER NOT NULL,
    block_time_sec INTEGER NOT NULL,
    claimed_at     INTEGER NOT NULL,
    PRIMARY KEY (chain_id, tx_hash, log_index)
  );

  CREATE TABLE IF NOT EXISTS mixtape_cover_quotes (
    quote_id          TEXT PRIMARY KEY,
    creator_id        INTEGER NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
    wallet_address    TEXT NOT NULL COLLATE NOCASE,
    chain_id          INTEGER NOT NULL,
    token_address     TEXT NOT NULL COLLATE NOCASE,
    treasury_address  TEXT NOT NULL COLLATE NOCASE,
    action            TEXT NOT NULL CHECK (action IN ('generate')),
    amount_wei        TEXT NOT NULL,
    start_block       INTEGER NOT NULL,
    created_at_sec    INTEGER NOT NULL,
    expires_at_sec    INTEGER NOT NULL,
    submitted_tx_hash TEXT COLLATE NOCASE,
    submitted_at_sec  INTEGER,
    submitted_prompt           TEXT,
    submitted_title            TEXT,
    reservation_released_at    INTEGER,
    reservation_release_reason TEXT,
    created_at                 INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_cover_quotes_wallet
    ON mixtape_cover_quotes(wallet_address, created_at DESC);

  CREATE TABLE IF NOT EXISTS mixtape_cover_jobs (
    job_id                  TEXT PRIMARY KEY,
    quote_id                TEXT NOT NULL UNIQUE REFERENCES mixtape_cover_quotes(quote_id),
    creator_id              INTEGER NOT NULL REFERENCES creators(id) ON DELETE CASCADE,
    wallet_address          TEXT NOT NULL COLLATE NOCASE,
    chain_id                INTEGER NOT NULL,
    token_address           TEXT NOT NULL COLLATE NOCASE,
    treasury_address        TEXT NOT NULL COLLATE NOCASE,
    action                  TEXT NOT NULL CHECK (action IN ('generate')),
    amount_wei              TEXT NOT NULL,
    tx_hash                 TEXT NOT NULL COLLATE NOCASE,
    log_index               INTEGER NOT NULL,
    prompt                  TEXT NOT NULL DEFAULT '',
    title                   TEXT NOT NULL DEFAULT '',
    status                  TEXT NOT NULL CHECK (
                              status IN ('paid', 'running', 'succeeded', 'failed_retryable', 'failed_exhausted')
                            ),
    retry_count             INTEGER NOT NULL DEFAULT 0,
    max_retries             INTEGER NOT NULL DEFAULT 3,
    uncertain_timeout_count INTEGER NOT NULL DEFAULT 0,
    max_uncertain_timeouts  INTEGER NOT NULL DEFAULT 1,
    lease_owner             TEXT,
    lease_expires_at        INTEGER,
    lease_fencing_token     INTEGER NOT NULL DEFAULT 0,
    last_error_code         TEXT,
    last_error_msg          TEXT,
    draft_mime_type         TEXT,
    draft_sha256            TEXT,
    draft_expires_at        INTEGER,
    commit_status           TEXT NOT NULL DEFAULT 'none' CHECK (
                              commit_status IN ('none', 'committing', 'committed')
                            ),
    commit_lease_owner      TEXT,
    commit_lease_expires_at INTEGER,
    grove_uri               TEXT,
    grove_storage_key       TEXT,
    grove_url               TEXT,
    created_at              INTEGER NOT NULL,
    updated_at              INTEGER NOT NULL,
    UNIQUE (chain_id, tx_hash, log_index)
  );
  CREATE INDEX IF NOT EXISTS idx_cover_jobs_wallet_status
    ON mixtape_cover_jobs(wallet_address, status, commit_status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS mixtape_cover_drafts (
    job_id        TEXT PRIMARY KEY REFERENCES mixtape_cover_jobs(job_id) ON DELETE CASCADE,
    fencing_token INTEGER NOT NULL,
    mime_type     TEXT NOT NULL,
    sha256        TEXT NOT NULL,
    image_base64  TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS mixtape_cover_provider_calls (
    call_id        TEXT PRIMARY KEY,
    job_id         TEXT NOT NULL,
    chain_id       INTEGER NOT NULL,
    wallet_address TEXT NOT NULL COLLATE NOCASE,
    model          TEXT NOT NULL,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_cover_provider_calls_chain
    ON mixtape_cover_provider_calls(chain_id, created_at);
`;

export function bootstrapSqlite(database: SqliteDb): void {
  database.exec(MIX_SCHEMA_DDL);
  database.exec(STATION_SCHEMA_DDL);
  database.exec(PLAYLIST_DRAFT_PAYMENTS_DDL);
  database.exec(PARTY_SESSIONS_DDL);
  database.exec(MIXTAPE_COVER_SCHEMA_DDL);
  database.exec(SCHEMA_META_DDL);

  const mixColumns = database.prepare("PRAGMA table_info(mixes)").all() as { name: string }[];
  for (const [name, definition] of [
    ["creators", "TEXT NOT NULL DEFAULT '[]'"],
    ["genre", "TEXT NOT NULL DEFAULT ''"],
    ["source_url", "TEXT NOT NULL DEFAULT ''"],
    ["cover_url", "TEXT"]
  ]) {
    if (!mixColumns.some((column) => column.name === name)) {
      try {
        database.exec(`ALTER TABLE mixes ADD COLUMN ${name} ${definition}`);
      } catch (error) {
        const columns = database.prepare("PRAGMA table_info(mixes)").all() as { name: string }[];
        if (!columns.some((column) => column.name === name)) throw error;
      }
    }
  }

  try {
    database.exec(`ALTER TABLE songs ADD COLUMN musicbrainz_id TEXT`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE songs ADD COLUMN youtube_url TEXT`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mix_moments ADD COLUMN segment_id INTEGER`);
  } catch {
    // exists
  }

  try {
    database.exec(`ALTER TABLE mixes ADD COLUMN is_public INTEGER NOT NULL DEFAULT 1`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mixes ADD COLUMN slug TEXT`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mixes ADD COLUMN published_at TEXT`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mixes ADD COLUMN creator_id INTEGER`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE creators ADD COLUMN metoken_address TEXT`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mixtape_cover_quotes ADD COLUMN submitted_prompt TEXT`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mixtape_cover_quotes ADD COLUMN submitted_title TEXT`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mixtape_cover_quotes ADD COLUMN reservation_released_at INTEGER`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE mixtape_cover_quotes ADD COLUMN reservation_release_reason TEXT`);
  } catch {
    // exists
  }

  try {
    database.exec(`ALTER TABLE songs ADD COLUMN embed_source_kind TEXT NOT NULL DEFAULT 'youtube'`);
  } catch {
    // exists
  }
  try {
    database.exec(`ALTER TABLE songs ADD COLUMN embed_iframe_url TEXT`);
  } catch {
    // exists
  }

  const songExtraColumns = [
    `ALTER TABLE songs ADD COLUMN release_date TEXT`,
    `ALTER TABLE songs ADD COLUMN album_title TEXT`,
    `ALTER TABLE songs ADD COLUMN audio_cid TEXT`,
    `ALTER TABLE songs ADD COLUMN audio_url TEXT`,
    `ALTER TABLE songs ADD COLUMN duration_seconds INTEGER`,
    `ALTER TABLE songs ADD COLUMN is_curated INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE songs ADD COLUMN creative_tv_url TEXT`,
    `ALTER TABLE songs ADD COLUMN creative_tv_post_id TEXT`,
    `ALTER TABLE songs ADD COLUMN livepeer_playback_id TEXT`
  ];
  for (const sql of songExtraColumns) {
    try {
      database.exec(sql);
    } catch {
      // exists
    }
  }

  database.exec(RECORDING_LINK_BACKFILL);

  database.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_mixes_slug_unique ON mixes(slug COLLATE NOCASE) WHERE slug IS NOT NULL AND TRIM(slug) <> ''`
  );

  const runVoiceCloneMigration = database
    .transaction(() => {
      if (!voiceClonesNeedsProviderUniqueMigrationSql(database)) return;
      database.exec(VOICE_CLONE_MIGRATION_DDL);
    })
    .immediate;

  try {
    runVoiceCloneMigration();
  } catch (error) {
    if (voiceClonesNeedsProviderUniqueMigrationSql(database)) throw error;
  }
}

function columnNamesFromPragma(rs: ResultSet): Set<string> {
  const nameIdx = rs.columns.indexOf("name");
  const names = new Set<string>();
  for (const row of rs.rows) {
    const raw =
      (row as { name?: unknown }).name ??
      (nameIdx >= 0 ? (row as Record<number, unknown>)[nameIdx] : (row as Record<number, unknown>)[1]);
    if (typeof raw === "string" && raw.length > 0) {
      names.add(raw);
    }
  }
  return names;
}

function isExpectedSchemaError(error: unknown): boolean {
  if (isTransientLibsqlError(error)) return false;
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /no such table|duplicate column|already exists/i.test(msg);
}

export async function bootstrapLibsql(client: Client): Promise<void> {
  // Fast path: 1 lightweight read instead of 22+ sequential DDL/PRAGMA round-trips on every cold start.
  try {
    const meta = await client.execute({
      sql: "SELECT value FROM _schema_meta WHERE key = ?",
      args: ["bootstrap_version"]
    });
    if (meta.rows.length > 0) {
      const valueIdx = meta.columns.indexOf("value");
      const row0 = meta.rows[0];
      const currentVersion =
        (row0 as { value?: unknown } | undefined)?.value ??
        (valueIdx >= 0 ? (row0 as Record<number, unknown> | undefined)?.[valueIdx] : undefined) ??
        (row0 as Record<number, unknown> | undefined)?.[0];
      if (String(currentVersion ?? "") === SCHEMA_BOOTSTRAP_VERSION) {
        return;
      }
    }
  } catch (error) {
    if (!isExpectedSchemaError(error)) {
      throw error;
    }
  }

  await client.executeMultiple(
    MIX_SCHEMA_DDL +
      STATION_SCHEMA_DDL +
      PLAYLIST_DRAFT_PAYMENTS_DDL +
      PARTY_SESSIONS_DDL +
      MIXTAPE_COVER_SCHEMA_DDL +
      SCHEMA_META_DDL
  );

  const [mixInfo, songInfo, momentInfo, creatorInfo, coverQuoteInfo] = await Promise.all([
    client.execute("PRAGMA table_info(mixes)"),
    client.execute("PRAGMA table_info(songs)"),
    client.execute("PRAGMA table_info(mix_moments)"),
    client.execute("PRAGMA table_info(creators)"),
    client.execute("PRAGMA table_info(mixtape_cover_quotes)")
  ]);

  const existingColumns: Record<string, Set<string>> = {
    mixes: columnNamesFromPragma(mixInfo),
    songs: columnNamesFromPragma(songInfo),
    mix_moments: columnNamesFromPragma(momentInfo),
    creators: columnNamesFromPragma(creatorInfo),
    mixtape_cover_quotes: columnNamesFromPragma(coverQuoteInfo)
  };

  const ensureColumn = async (table: keyof typeof existingColumns, column: string, definition: string) => {
    if (existingColumns[table].has(column)) return;
    try {
      await client.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      existingColumns[table].add(column);
    } catch (error) {
      if (!isExpectedSchemaError(error)) throw error;
      const refreshed = await client.execute(`PRAGMA table_info(${table})`);
      if (!columnNamesFromPragma(refreshed).has(column)) throw error;
      existingColumns[table].add(column);
    }
  };

  for (const [name, definition] of [
    ["creators", "TEXT NOT NULL DEFAULT '[]'"],
    ["genre", "TEXT NOT NULL DEFAULT ''"],
    ["source_url", "TEXT NOT NULL DEFAULT ''"],
    ["cover_url", "TEXT"],
    ["is_public", "INTEGER NOT NULL DEFAULT 1"],
    ["slug", "TEXT"],
    ["published_at", "TEXT"],
    ["creator_id", "INTEGER"]
  ] as const) {
    await ensureColumn("mixes", name, definition);
  }

  await ensureColumn("mix_moments", "segment_id", "INTEGER");
  await ensureColumn("creators", "metoken_address", "TEXT");
  await ensureColumn("mixtape_cover_quotes", "submitted_prompt", "TEXT");
  await ensureColumn("mixtape_cover_quotes", "submitted_title", "TEXT");
  await ensureColumn("mixtape_cover_quotes", "reservation_released_at", "INTEGER");
  await ensureColumn("mixtape_cover_quotes", "reservation_release_reason", "TEXT");

  for (const [name, definition] of [
    ["musicbrainz_id", "TEXT"],
    ["youtube_url", "TEXT"],
    ["embed_source_kind", "TEXT NOT NULL DEFAULT 'youtube'"],
    ["embed_iframe_url", "TEXT"],
    ["release_date", "TEXT"],
    ["album_title", "TEXT"],
    ["audio_cid", "TEXT"],
    ["audio_url", "TEXT"],
    ["duration_seconds", "INTEGER"],
    ["is_curated", "INTEGER NOT NULL DEFAULT 0"],
    ["creative_tv_url", "TEXT"],
    ["creative_tv_post_id", "TEXT"],
    ["livepeer_playback_id", "TEXT"]
  ] as const) {
    await ensureColumn("songs", name, definition);
  }

  await client.executeMultiple(RECORDING_LINK_BACKFILL);

  try {
    await client.execute(`CREATE UNIQUE INDEX IF NOT EXISTS idx_mixes_slug_unique ON mixes(slug COLLATE NOCASE) WHERE slug IS NOT NULL AND TRIM(slug) <> ''`);
  } catch (error) {
    if (!isExpectedSchemaError(error)) throw error;
  }

  async function voiceClonesNeedsProviderUniqueMigrationRemote(): Promise<boolean> {
    const rs = await client.execute(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'voice_clones'`
    );
    if (rs.rows.length === 0) return false;
    const sqlIdx = rs.columns.indexOf("sql");
    const row0 = rs.rows[0];
    const cell = sqlIdx >= 0 && row0 ? row0[sqlIdx] : "";
    const sql = String(cell ?? "");
    return sql.includes("UNIQUE(provider, external_voice_id)") && !sql.includes("UNIQUE(creator_id,");
  }

  if (await voiceClonesNeedsProviderUniqueMigrationRemote()) {
    await client.executeMultiple(VOICE_CLONE_MIGRATION_DDL);
  }

  await client.execute({
    sql: "INSERT OR REPLACE INTO _schema_meta (key, value) VALUES (?, ?)",
    args: ["bootstrap_version", SCHEMA_BOOTSTRAP_VERSION]
  });
}

#!/usr/bin/env node
/**
 * Mixtape MCP Server
 * Exposes Mixtape read-only capabilities to any MCP client (Claude, Cursor, ChatGPT, Gemini, etc.)
 * Run: npx tsx mcp-server.ts
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// ============================================
// CONFIGURATION
// ============================================
export const DEFAULT_MIXTAPE_API_BASE = "http://localhost:3000/app/api";
export const DEFAULT_MIXTAPE_APP_URL = "https://mixtape.creativeplatform.xyz/app";
const API_REQUEST_TIMEOUT_MS = 15_000;

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

const PositiveIntIdSchema = z.union([
  z.number().int().positive(),
  z.string().regex(/^[1-9]\d*$/, "Must be a positive integer ID"),
]);

function normalizePositiveId(id: number | string): number {
  return typeof id === "number" ? id : Number.parseInt(id, 10);
}

// ============================================
// ZOD SCHEMAS FOR TOOL INPUTS
// ============================================
export const SearchTracksSchema = z.object({
  query: z.string().trim().min(1).describe("Search query for tracks, artists, or playlists"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .default(10)
    .describe("Maximum number of songs and mixes to return (default 10)"),
});

export const GetCreatorSchema = z.object({
  creatorId: PositiveIntIdSchema.describe("Positive numeric Mixtape creator ID"),
});

export const GetTrackMetadataSchema = z.object({
  trackId: PositiveIntIdSchema.describe("Positive numeric Mixtape song ID"),
});

export const ListMixesSchema = z.object({
  query: z.string().trim().optional().describe("Optional search query to filter public mixes"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .default(10)
    .describe("Maximum number of mixes to return (default 10)"),
});

export const GetMixSchema = z.object({
  mixId: PositiveIntIdSchema.describe("Positive numeric Mixtape mix ID"),
});

export const ListStationsSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .default(20)
    .describe("Maximum number of public stations to return (default 20)"),
});

function toToolInputSchema(schema: z.ZodType): Tool["inputSchema"] {
  const jsonSchema = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = jsonSchema;
  return {
    type: "object",
    ...rest,
  } as Tool["inputSchema"];
}

// ============================================
// API RESPONSE TYPES
// ============================================
interface ApiSong {
  id: number;
  title: string;
  artist: string;
  albumTitle?: string;
  releaseYear?: string;
  releaseDate?: string;
  duration?: string;
  durationSeconds?: number | null;
  bpm?: string;
  energy?: string;
  moodTags?: string[];
  sceneTags?: string[];
  notes?: string;
  audioUrl?: string;
  audioCid?: string;
  listenUrl?: string;
  youtubeUrl?: string;
  musicbrainzId?: string;
  musicbrainzUrl?: string;
  creativeTvUrl?: string;
  livepeerPlaybackId?: string;
  isCurated?: boolean;
  mixCount?: number;
  mixIds?: number[];
}

interface ApiMixTrack {
  songId: number;
  title: string;
  artist: string;
  albumTitle?: string;
  duration?: string;
  durationSeconds?: number | null;
  bpm?: string;
  moodTags?: string[];
  audioUrl?: string;
  listenUrl?: string;
}

interface ApiMix {
  id: number;
  slug: string;
  title: string;
  creators?: string[];
  genre?: string;
  vibe?: string;
  useCase?: string;
  description?: string;
  duration?: string;
  djPersona?: string;
  shareNote?: string;
  tags?: string[];
  tracks?: ApiMixTrack[];
  creatorId?: number | null;
  isPublic?: boolean;
  publishedAt?: string | null;
}

interface ApiCreator {
  id: number;
  displayName?: string;
  walletAddress?: string;
  meTokenAddress?: string;
  avatarUrl?: string;
}

interface ApiStation {
  id: number;
  creatorId: number;
  handle: string;
  name: string;
  tagline?: string;
  coverUrl?: string;
  seedMixId?: number | null;
  isPublic?: boolean;
}

export interface MixtapeMcpOptions {
  apiBase?: string;
  appUrl?: string;
  fetchFn?: typeof fetch;
}

function textResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

// ============================================
// MCP SERVER FACTORY
// ============================================
export function createMixtapeMcpServer(options: MixtapeMcpOptions = {}) {
  const apiBase = normalizeBaseUrl(
    options.apiBase || process.env.MIXTAPE_API_BASE || DEFAULT_MIXTAPE_API_BASE
  );
  const appUrl = normalizeBaseUrl(
    options.appUrl || process.env.MIXTAPE_APP_URL || DEFAULT_MIXTAPE_APP_URL
  );
  const fetchFn = options.fetchFn ?? fetch;

  async function fetchApi<T>(
    endpoint: string,
    params?: Record<string, string | number | undefined>
  ): Promise<T> {
    const url = new URL(`${apiBase}${endpoint}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }
    const res = await fetchFn(url.toString(), {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`API error ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
  }

  function songPlayUrl(songId: number): string {
    return `${appUrl}/songs/${songId}`;
  }

  function mixPlayUrl(slug: string): string {
    return `${appUrl}/m/${encodeURIComponent(slug)}`;
  }

  function stationUrl(handle: string): string {
    return `${appUrl}/s/${encodeURIComponent(handle)}`;
  }

  async function searchTracks(args: z.infer<typeof SearchTracksSchema>) {
    const data = await fetchApi<{ songs?: ApiSong[]; mixes?: ApiMix[] }>("/search", {
      q: args.query,
    });
    const songs = Array.isArray(data.songs) ? data.songs.slice(0, args.limit) : [];
    const mixes = Array.isArray(data.mixes) ? data.mixes.slice(0, args.limit) : [];

    return textResult({
      query: args.query,
      results: songs.map((song) => ({
        id: song.id,
        title: song.title,
        artist: song.artist,
        albumTitle: song.albumTitle ?? "",
        duration: song.duration ?? "",
        durationSeconds: song.durationSeconds ?? null,
        releaseYear: song.releaseYear ?? "",
        moodTags: song.moodTags ?? [],
        sceneTags: song.sceneTags ?? [],
        playUrl: songPlayUrl(song.id),
      })),
      mixes: mixes.map((mix) => ({
        id: mix.id,
        slug: mix.slug,
        title: mix.title,
        creators: mix.creators ?? [],
        genre: mix.genre ?? "",
        vibe: mix.vibe ?? "",
        description: mix.description ?? "",
        trackCount: Array.isArray(mix.tracks) ? mix.tracks.length : 0,
        playUrl: mixPlayUrl(mix.slug),
      })),
    });
  }

  async function getCreator(args: z.infer<typeof GetCreatorSchema>) {
    const id = normalizePositiveId(args.creatorId);
    const data = await fetchApi<{ creator?: ApiCreator }>(
      `/creators/${encodeURIComponent(String(id))}`
    );
    if (!data.creator) {
      throw new Error(`Creator ${id} not found`);
    }
    const { creator } = data;
    return textResult({
      id: creator.id,
      displayName: creator.displayName ?? "",
      walletAddress: creator.walletAddress ?? "",
      meTokenAddress: creator.meTokenAddress ?? "",
      avatarUrl: creator.avatarUrl ?? "",
    });
  }

  async function getTrackMetadata(args: z.infer<typeof GetTrackMetadataSchema>) {
    const id = normalizePositiveId(args.trackId);
    const data = await fetchApi<{ song?: ApiSong }>(
      `/songs/${encodeURIComponent(String(id))}`
    );
    if (!data.song) {
      throw new Error(`Track ${id} not found`);
    }
    const { song } = data;
    return textResult({
      id: song.id,
      title: song.title,
      artist: song.artist,
      albumTitle: song.albumTitle ?? "",
      releaseYear: song.releaseYear ?? "",
      releaseDate: song.releaseDate ?? "",
      duration: song.duration ?? "",
      durationSeconds: song.durationSeconds ?? null,
      bpm: song.bpm ?? "",
      energy: song.energy ?? "",
      moodTags: song.moodTags ?? [],
      sceneTags: song.sceneTags ?? [],
      notes: song.notes ?? "",
      audioUrl: song.audioUrl ?? "",
      audioCid: song.audioCid ?? "",
      listenUrl: song.listenUrl ?? "",
      youtubeUrl: song.youtubeUrl ?? "",
      musicbrainzId: song.musicbrainzId ?? "",
      musicbrainzUrl: song.musicbrainzUrl ?? "",
      creativeTvUrl: song.creativeTvUrl ?? "",
      livepeerPlaybackId: song.livepeerPlaybackId ?? "",
      isCurated: Boolean(song.isCurated),
      mixCount: song.mixCount ?? 0,
      mixIds: song.mixIds ?? [],
      playUrl: songPlayUrl(song.id),
    });
  }

  async function listMixes(args: z.infer<typeof ListMixesSchema>) {
    const data = await fetchApi<{ mixes?: ApiMix[] }>("/mixes", {
      q: args.query,
    });
    const mixes = Array.isArray(data.mixes) ? data.mixes.slice(0, args.limit) : [];
    return textResult({
      query: args.query ?? "",
      mixes: mixes.map((mix) => ({
        id: mix.id,
        slug: mix.slug,
        title: mix.title,
        creators: mix.creators ?? [],
        genre: mix.genre ?? "",
        vibe: mix.vibe ?? "",
        useCase: mix.useCase ?? "",
        description: mix.description ?? "",
        tags: mix.tags ?? [],
        trackCount: Array.isArray(mix.tracks) ? mix.tracks.length : 0,
        creatorId: mix.creatorId ?? null,
        playUrl: mixPlayUrl(mix.slug),
      })),
    });
  }

  async function getMix(args: z.infer<typeof GetMixSchema>) {
    const id = normalizePositiveId(args.mixId);
    const data = await fetchApi<{ mix?: ApiMix }>(
      `/mixes/${encodeURIComponent(String(id))}`
    );
    if (!data.mix) {
      throw new Error(`Mix ${id} not found`);
    }
    const { mix } = data;
    const tracks = Array.isArray(mix.tracks) ? mix.tracks : [];
    return textResult({
      id: mix.id,
      slug: mix.slug,
      title: mix.title,
      creators: mix.creators ?? [],
      genre: mix.genre ?? "",
      vibe: mix.vibe ?? "",
      useCase: mix.useCase ?? "",
      description: mix.description ?? "",
      duration: mix.duration ?? "",
      djPersona: mix.djPersona ?? "",
      shareNote: mix.shareNote ?? "",
      tags: mix.tags ?? [],
      creatorId: mix.creatorId ?? null,
      trackCount: tracks.length,
      tracks: tracks.map((track) => ({
        songId: track.songId,
        title: track.title,
        artist: track.artist,
        albumTitle: track.albumTitle ?? "",
        duration: track.duration ?? "",
        durationSeconds: track.durationSeconds ?? null,
        bpm: track.bpm ?? "",
        moodTags: track.moodTags ?? [],
        audioUrl: track.audioUrl ?? "",
        listenUrl: track.listenUrl ?? "",
        playUrl: songPlayUrl(track.songId),
      })),
      playUrl: mixPlayUrl(mix.slug),
    });
  }

  async function listStations(args: z.infer<typeof ListStationsSchema>) {
    const data = await fetchApi<{ stations?: ApiStation[] }>("/stations");
    const stations = Array.isArray(data.stations) ? data.stations.slice(0, args.limit) : [];
    return textResult({
      stations: stations.map((station) => ({
        id: station.id,
        creatorId: station.creatorId,
        handle: station.handle,
        name: station.name,
        tagline: station.tagline ?? "",
        coverUrl: station.coverUrl ?? "",
        seedMixId: station.seedMixId ?? null,
        stationUrl: stationUrl(station.handle),
      })),
    });
  }

  const tools: Tool[] = [
    {
      name: "search_tracks",
      description: "Search public Mixtape tracks and playlists by title, artist, tag, or vibe",
      inputSchema: toToolInputSchema(SearchTracksSchema),
    },
    {
      name: "get_creator",
      description: "Get a Mixtape creator profile by positive numeric creator ID",
      inputSchema: toToolInputSchema(GetCreatorSchema),
    },
    {
      name: "get_track_metadata",
      description: "Get full metadata for a Mixtape song by numeric song ID",
      inputSchema: toToolInputSchema(GetTrackMetadataSchema),
    },
    {
      name: "list_mixes",
      description: "List or search public Mixtape playlists (mixes)",
      inputSchema: toToolInputSchema(ListMixesSchema),
    },
    {
      name: "get_mix",
      description: "Get a public Mixtape playlist and its full tracklist by numeric mix ID",
      inputSchema: toToolInputSchema(GetMixSchema),
    },
    {
      name: "list_stations",
      description: "List public Mixtape radio stations",
      inputSchema: toToolInputSchema(ListStationsSchema),
    },
  ];

  const server = new Server(
    { name: "mixtape-mcp", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      switch (name) {
        case "search_tracks":
          return await searchTracks(SearchTracksSchema.parse(args ?? {}));
        case "get_creator":
          return await getCreator(GetCreatorSchema.parse(args ?? {}));
        case "get_track_metadata":
          return await getTrackMetadata(GetTrackMetadataSchema.parse(args ?? {}));
        case "list_mixes":
          return await listMixes(ListMixesSchema.parse(args ?? {}));
        case "get_mix":
          return await getMix(GetMixSchema.parse(args ?? {}));
        case "list_stations":
          return await listStations(ListStationsSchema.parse(args ?? {}));
        default:
          throw new Error(`Unknown tool: ${name}`);
      }
    } catch (error) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Error: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        isError: true,
      };
    }
  });

  return server;
}

// ============================================
// START SERVER WHEN RUN DIRECTLY
// ============================================
function isDirectExecution(): boolean {
  const entrypoint = process.argv[1];
  if (!entrypoint) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entrypoint)).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(entrypoint)).href;
  }
}

if (isDirectExecution()) {
  const server = createMixtapeMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Mixtape MCP server running on stdio");
}
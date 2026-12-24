#!/usr/bin/env node
/**
 * Mixtape MCP Server
 * Exposes Mixtape read-only capabilities to any MCP client (Claude, Cursor, ChatGPT, Gemini, etc.)
 * Run: npx tsx mcp-server.ts
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// ============================================
// CONFIGURATION
// ============================================
const MIXTAPE_API_BASE = process.env.MIXTAPE_API_BASE || "http://localhost:3000/api";
const MIXTAPE_APP_URL = process.env.MIXTAPE_APP_URL || "https://air.creativeplatform.xyz/app";

// ============================================
// ZOD SCHEMAS FOR TOOL INPUTS
// ============================================
const SearchTracksSchema = z.object({
  query: z.string().describe("Search query for tracks, artists, or playlists"),
  limit: z.number().optional().default(10),
});

const GetCreatorSchema = z.object({
  address: z.string().describe("Ethereum address (0x...) or Lens handle"),
});

const GetTrackMetadataSchema = z.object({
  trackId: z.string().describe("Track ID from Mixtape"),
});

const CreatePlaylistSchema = z.object({
  mood: z.string().describe("Mood/vibe (e.g., 'chill', 'workout', 'party')"),
  genre: z.string().optional().describe("Genre filter"),
  length: z.number().optional().default(10).describe("Number of tracks"),
  seedTrackId: z.string().optional().describe("Optional seed track for recommendations"),
});

const GetYieldRatesSchema = z.object({});

const GetOrbReputationSchema = z.object({
  did: z.string().describe("Decentralized Identifier (did:orb:...)"),
});

const GetTrendingSchema = z.object({
  timeframe: z.enum(["1h", "24h", "7d", "30d"]).optional().default("24h"),
  limit: z.number().optional().default(10),
});

const GetCreatorEarningsSchema = z.object({
  address: z.string().describe("Creator wallet address"),
  timeframe: z.enum(["24h", "7d", "30d", "all"]).optional().default("30d"),
});

// ============================================
// HTTP HELPER
// ============================================
async function fetchApi<T>(endpoint: string, params?: Record<string, any>): Promise<T> {
  const url = new URL(`${MIXTAPE_API_BASE}${endpoint}`);
  if (params) {
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined) url.searchParams.set(key, String(value));
    });
  }
  const res = await fetch(url.toString(), {
    headers: { "Accept": "application/json" },
  });
  if (!res.ok) {
    throw new Error(`API error ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

// ============================================
// TOOL IMPLEMENTATIONS
// ============================================
async function searchTracks(args: z.infer<typeof SearchTracksSchema>) {
  const data = await fetchApi<any[]>("/search", { q: args.query, limit: args.limit });
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        results: data.map((t: any) => ({
          id: t.id,
          title: t.title,
          artist: t.artist,
          coverUrl: t.coverUrl,
          duration: t.duration,
          playUrl: `${MIXTAPE_APP_URL}/track/${t.id}`,
        })),
        query: args.query,
      }, null, 2),
    }],
  };
}

async function getCreator(args: z.infer<typeof GetCreatorSchema>) {
  const data = await fetchApi<any>(`/creators/${args.address}`);
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        address: data.address,
        handle: data.handle,
        name: data.name,
        bio: data.bio,
        avatar: data.avatar,
        meToken: data.meToken ? {
          address: data.meToken.address,
          symbol: data.meToken.symbol,
          price: data.meToken.price,
          marketCap: data.meToken.marketCap,
          holders: data.meToken.holders,
        } : null,
        stats: {
          followers: data.followers,
          following: data.following,
          tracks: data.tracksCount,
          playlists: data.playlistsCount,
          totalEarnings: data.totalEarnings,
        },
        profileUrl: `${MIXTAPE_APP_URL}/creator/${args.address}`,
      }, null, 2),
    }],
  };
}

async function getTrackMetadata(args: z.infer<typeof GetTrackMetadataSchema>) {
  const data = await fetchApi<any>(`/songs/${args.trackId}`);
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        id: data.id,
        title: data.title,
        artist: data.artist,
        album: data.album,
        coverUrl: data.coverUrl,
        audioUrl: data.audioUrl,
        duration: data.duration,
        genre: data.genre,
        mood: data.mood,
        bpm: data.bpm,
        key: data.key,
        splits: data.splits, // 0xSplits recipients
        creativePixels: data.creativePixels, // ERC-1155 IDs
        lyrics: data.lyrics,
        credits: data.credits,
        playUrl: `${MIXTAPE_APP_URL}/track/${args.trackId}`,
      }, null, 2),
    }],
  };
}

async function createPlaylist(args: z.infer<typeof CreatePlaylistSchema>) {
  const data = await fetchApi<any>("/mixes/generate", {
    mood: args.mood,
    genre: args.genre,
    length: args.length,
    seedTrackId: args.seedTrackId,
  });
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        playlistId: data.id,
        title: data.title,
        description: data.description,
        coverUrl: data.coverUrl,
        trackCount: data.tracks.length,
        tracks: data.tracks.map((t: any) => ({
          id: t.id,
          title: t.title,
          artist: t.artist,
          duration: t.duration,
        })),
        playUrl: `${MIXTAPE_APP_URL}/mix/${data.id}`,
        shareUrl: `${MIXTAPE_APP_URL}/share/${data.id}`,
      }, null, 2),
    }],
  };
}

async function getYieldRates() {
  const data = await fetchApi<any>("/creative-bank/yield");
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        usdc: { apy: data.usdcApy, tvl: data.usdcTvl },
        eth: { apy: data.ethApy, tvl: data.ethTvl },
        mixtapeToken: { apy: data.mixtapeApy, tvl: data.mixtapeTvl },
        lastUpdated: data.timestamp,
      }, null, 2),
    }],
  };
}

async function getOrbReputation(args: z.infer<typeof GetOrbReputationSchema>) {
  const data = await fetchApi<any>(`/orb/reputation/${args.did}`);
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        did: data.did,
        score: data.score,
        tier: data.tier, // "bronze" | "silver" | "gold" | "platinum"
        attestations: data.attestations,
        socialGraph: {
          followers: data.followers,
          following: data.following,
          mutualConnections: data.mutualConnections,
        },
        verifiedCredentials: data.verifiedCredentials,
      }, null, 2),
    }],
  };
}

async function getTrending(args: z.infer<typeof GetTrendingSchema>) {
  const data = await fetchApi<any[]>("/trending", { timeframe: args.timeframe, limit: args.limit });
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        timeframe: args.timeframe,
        tracks: data.map((t: any) => ({
          id: t.id,
          title: t.title,
          artist: t.artist,
          coverUrl: t.coverUrl,
          plays: t.plays,
          tips: t.tips,
          playUrl: `${MIXTAPE_APP_URL}/track/${t.id}`,
        })),
      }, null, 2),
    }],
  };
}

async function getCreatorEarnings(args: z.infer<typeof GetCreatorEarningsSchema>) {
  const data = await fetchApi<any>(`/creators/${args.address}/earnings`, { timeframe: args.timeframe });
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        address: args.address,
        timeframe: args.timeframe,
        total: data.total,
        breakdown: {
          streaming: data.streaming,
          tips: data.tips,
          meTokenRoyalties: data.meTokenRoyalties,
          creativePixelsSales: data.creativePixelsSales,
          creativeBankYield: data.creativeBankYield,
        },
        history: data.history, // [{ date, amount, source }]
      }, null, 2),
    }],
  };
}

// ============================================
// MCP SERVER SETUP
// ============================================
const server = new Server(
  { name: "mixtape-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "search_tracks",
      description: "Search Mixtape for tracks, artists, or playlists",
      inputSchema: SearchTracksSchema.shape,
    },
    {
      name: "get_creator",
      description: "Get creator profile, meToken stats, and earnings summary",
      inputSchema: GetCreatorSchema.shape,
    },
    {
      name: "get_track_metadata",
      description: "Get full track metadata including splits, Creative Pixels, lyrics, credits",
      inputSchema: GetTrackMetadataSchema.shape,
    },
    {
      name: "create_playlist",
      description: "Generate a playlist from mood/genre/length (AI-curated)",
      inputSchema: CreatePlaylistSchema.shape,
    },
    {
      name: "get_yield_rates",
      description: "Get current Creative Bank yield rates for USDC, ETH, Mixtape token",
      inputSchema: GetYieldRatesSchema.shape,
    },
    {
      name: "get_orb_reputation",
      description: "Get Orb reputation score, tier, and social graph for a DID",
      inputSchema: GetOrbReputationSchema.shape,
    },
    {
      name: "get_trending",
      description: "Get trending tracks on Mixtape (1h, 24h, 7d, 30d)",
      inputSchema: GetTrendingSchema.shape,
    },
    {
      name: "get_creator_earnings",
      description: "Get detailed earnings breakdown for a creator",
      inputSchema: GetCreatorEarningsSchema.shape,
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  try {
    switch (name) {
      case "search_tracks":
        return await searchTracks(SearchTracksSchema.parse(args));
      case "get_creator":
        return await getCreator(GetCreatorSchema.parse(args));
      case "get_track_metadata":
        return await getTrackMetadata(GetTrackMetadataSchema.parse(args));
      case "create_playlist":
        return await createPlaylist(CreatePlaylistSchema.parse(args));
      case "get_yield_rates":
        GetYieldRatesSchema.parse(args);
        return await getYieldRates();
      case "get_orb_reputation":
        return await getOrbReputation(GetOrbReputationSchema.parse(args));
      case "get_trending":
        return await getTrending(GetTrendingSchema.parse(args));
      case "get_creator_earnings":
        return await getCreatorEarnings(GetCreatorEarningsSchema.parse(args));
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [{
        type: "text",
        text: `Error: ${error instanceof Error ? error.message : String(error)}`,
      }],
      isError: true,
    };
  }
});

// ============================================
// START SERVER
// ============================================
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Mixtape MCP server running on stdio");
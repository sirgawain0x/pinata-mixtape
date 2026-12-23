import type { EmbedSourceKind } from "./embed-sources";
import type { MixInput } from "./mixtapes";
import { youtubeVideoId } from "./youtube";

export type EditorAiMode = "fill" | "regenerate";
export type EditorTrackOrigin = "manual" | "ai";
export type EditableMetadataField =
  | "title"
  | "description"
  | "genre"
  | "vibe"
  | "useCase"
  | "slug"
  | "creators"
  | "djPersona";

export type EditorFormTrack = {
  title: string;
  artist: string;
  releaseYear: string;
  releaseDate: string;
  albumTitle: string;
  duration: string;
  bpm: string;
  energy: string;
  moodTags: string[];
  sceneTags: string[];
  youtubeUrl: string;
  creativeTvUrl: string;
  listenUrl: string;
  musicbrainzId: string;
  musicbrainzUrl: string;
  embedSourceKind: EmbedSourceKind;
  embedIframeUrl: string;
  notes: string;
  origin: EditorTrackOrigin;
};

export type EditorFormSnapshot = {
  title: string;
  description: string;
  genre: string;
  vibe: string;
  useCase: string;
  slug: string;
  creators: string;
  sourceUrl: string;
  djPersona: string;
  tracks: EditorFormTrack[];
};

export const MAX_AI_REQUEST_CHARS = 18_000;
const MAX_PROMPT_TRACK_SUMMARY = 25;
const MAX_PROMPT_CHARS = 4_000;

export function trackDedupeKey(
  track: Pick<EditorFormTrack, "youtubeUrl" | "artist" | "title">
): string {
  const yt = track.youtubeUrl.trim();
  if (yt) return `yt:${yt}`;
  return `${track.artist.trim().toLowerCase()}::${track.title.trim().toLowerCase()}`;
}

type TrackIdentity = Pick<EditorFormTrack, "youtubeUrl" | "musicbrainzId" | "artist" | "title">;

function trackStrongKeys(track: Pick<EditorFormTrack, "youtubeUrl" | "musicbrainzId">): string[] {
  const keys: string[] = [];
  const rawMbId = track.musicbrainzId.trim();
  if (rawMbId) {
    if (/^yt:/i.test(rawMbId)) {
      const id = rawMbId.slice(3).trim();
      if (id) {
        keys.push(`mb:yt:${id}`);
        keys.push(`ytid:${id}`);
      }
    } else {
      keys.push(`mb:${rawMbId.toLowerCase()}`);
    }
  }
  const rawYt = track.youtubeUrl.trim();
  if (rawYt) {
    const videoId = youtubeVideoId(rawYt);
    if (videoId) keys.push(`ytid:${videoId}`);
    keys.push(`yt:${rawYt}`);
  }
  return keys;
}

function trackArtistTitleKey(track: Pick<EditorFormTrack, "artist" | "title">): string {
  const artist = track.artist.trim().toLowerCase();
  const title = track.title.trim().toLowerCase();
  return artist && title ? `at:${artist}::${title}` : "";
}

export function trackDedupeKeys(track: TrackIdentity): string[] {
  const keys = trackStrongKeys(track);
  const atKey = trackArtistTitleKey(track);
  if (atKey) keys.push(atKey);
  return keys;
}

/**
 * Two-tier track deduplication:
 * - When both tracks have recording/video identifiers, compare strong IDs only
 *   so remasters, live versions, and alternate recordings with the same title/artist are kept.
 * - When either track lacks strong IDs (e.g. compressed URL-stripped draft), fall back to artist::title.
 */
export function areTracksDuplicate(a: TrackIdentity, b: TrackIdentity): boolean {
  const strongA = trackStrongKeys(a);
  const strongB = trackStrongKeys(b);
  if (strongA.length > 0 && strongB.length > 0) {
    const setB = new Set(strongB);
    return strongA.some((key) => setB.has(key));
  }
  const atA = trackArtistTitleKey(a);
  const atB = trackArtistTitleKey(b);
  return atA !== "" && atA === atB;
}

function isDuplicateOfAny(list: readonly TrackIdentity[], candidate: TrackIdentity): boolean {
  return list.some((existing) => areTracksDuplicate(existing, candidate));
}

export function mergeTracksForEditor(
  currentTracks: EditorFormTrack[],
  mappedTracks: EditorFormTrack[],
  mode: EditorAiMode
): {
  nextTracks: EditorFormTrack[];
  addedTrackCount: number;
  replacedAiTrackCount: number;
} {
  const taggedIncoming: EditorFormTrack[] = mappedTracks.map((track) => ({
    ...track,
    origin: "ai",
  }));

  if (mode === "fill") {
    const uniqueNew: EditorFormTrack[] = [];
    for (const candidate of taggedIncoming) {
      if (isDuplicateOfAny(currentTracks, candidate) || isDuplicateOfAny(uniqueNew, candidate)) {
        continue;
      }
      uniqueNew.push(candidate);
    }
    return {
      nextTracks: uniqueNew.length > 0 ? [...currentTracks, ...uniqueNew] : currentTracks,
      addedTrackCount: uniqueNew.length,
      replacedAiTrackCount: 0,
    };
  }

  // Regenerate mode: compare against BOTH manual and previous AI tracks so repeated
  // suggestions cannot be treated as fresh and wipe other existing AI tracks.
  const freshSuggestions: EditorFormTrack[] = [];
  for (const candidate of taggedIncoming) {
    if (isDuplicateOfAny(currentTracks, candidate) || isDuplicateOfAny(freshSuggestions, candidate)) {
      continue;
    }
    freshSuggestions.push(candidate);
  }

  if (freshSuggestions.length === 0) {
    return {
      nextTracks: currentTracks,
      addedTrackCount: 0,
      replacedAiTrackCount: 0,
    };
  }

  const keptManualTracks = currentTracks.filter((track) => track.origin !== "ai");
  return {
    nextTracks: [...keptManualTracks, ...freshSuggestions],
    addedTrackCount: freshSuggestions.length,
    replacedAiTrackCount: currentTracks.length - keptManualTracks.length,
  };
}

function summarizeTracksForPrompt(tracks: EditorFormTrack[]): string {
  const shown = tracks.slice(0, MAX_PROMPT_TRACK_SUMMARY).map((t) => `${t.title} by ${t.artist}`);
  const extra = tracks.length - shown.length;
  return extra > 0 ? `${shown.join("; ")} (+${extra} more)` : shown.join("; ");
}

function splitCreators(value: string): string[] {
  return value
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .slice(0, 20);
}

type CompactPreviousTrack = {
  title: string;
  artist: string;
  musicbrainzId?: string;
  releaseYear?: string;
  youtubeUrl?: string;
};

type CompactPreviousDraft = {
  title?: string;
  description?: string;
  creators?: string[];
  genre?: string;
  sourceUrl?: string;
  vibe?: string;
  useCase?: string;
  djPersona?: string;
  slug?: string;
  tracks?: CompactPreviousTrack[];
};

function compactTrack(track: EditorFormTrack, includeOptionalLinks: boolean): CompactPreviousTrack {
  const out: CompactPreviousTrack = {
    title: track.title.trim().slice(0, 120),
    artist: track.artist.trim().slice(0, 80),
  };
  const mbId = track.musicbrainzId.trim().slice(0, 64);
  if (mbId) out.musicbrainzId = mbId;
  if (includeOptionalLinks) {
    const year = track.releaseYear.trim().slice(0, 8);
    if (year) out.releaseYear = year;
    const yt = track.youtubeUrl.trim();
    if (yt && yt.length <= 128) out.youtubeUrl = yt;
  }
  return out;
}

export function buildCompactAiDraftPayload(params: {
  snapshot: EditorFormSnapshot;
  note: string;
  mode: EditorAiMode;
}): {
  messages: Array<{ role: "user"; content: string }>;
  previousDraft: CompactPreviousDraft | null;
} {
  const { snapshot, note, mode } = params;
  const trimmedCreators = splitCreators(snapshot.creators);
  const manualTracks = snapshot.tracks.filter((track) => track.origin !== "ai");
  const aiTracks = snapshot.tracks.filter((track) => track.origin === "ai");

  const contextLines = [
    note ? `User note: ${note}` : "",
    snapshot.title.trim() ? `Current title: ${snapshot.title.trim()}` : "",
    trimmedCreators.length ? `Current creators: ${trimmedCreators.join(", ")}` : "",
    snapshot.genre.trim() ? `Current genre: ${snapshot.genre.trim()}` : "",
    snapshot.description.trim() ? `Current description: ${snapshot.description.trim().slice(0, 300)}` : "",
    snapshot.vibe.trim() ? `Current vibe: ${snapshot.vibe.trim()}` : "",
    snapshot.useCase.trim() ? `Current use case: ${snapshot.useCase.trim()}` : "",
    snapshot.sourceUrl.trim() ? `External source link: ${snapshot.sourceUrl.trim().slice(0, 200)}` : "",
    mode === "regenerate"
      ? [
          manualTracks.length > 0
            ? `Manual tracks to KEEP: ${summarizeTracksForPrompt(manualTracks)}`
            : "",
          aiTracks.length > 0
            ? `Previous AI tracks to REPLACE with fresh suggestions: ${summarizeTracksForPrompt(aiTracks)}`
            : "",
        ]
          .filter(Boolean)
          .join("\n")
      : snapshot.tracks.length > 0
        ? `Current tracks: ${summarizeTracksForPrompt(snapshot.tracks)}`
        : "",
  ].filter(Boolean);

  const rawInstruction =
    mode === "regenerate"
      ? `Regenerate fresh playlist suggestions (title, description, genre, vibe, useCase, djPersona, slug) and suggest 5 NEW real playable YouTube tracks in songQueries that differ from any previous AI suggestions. Do not ask follow-up questions; return the playlist draft directly. Keep any manual tracks listed below and leave sourceUrl empty unless provided.\n${contextLines.join("\n")}`
      : snapshot.tracks.length === 0
        ? `Fill out all playlist form fields right now (title, description, genre, vibe, useCase, djPersona, slug) and suggest 5 real playable YouTube tracks in songQueries. Do not ask follow-up questions; return the completed playlist draft directly. Leave sourceUrl empty unless provided.\n${contextLines.join("\n")}`
        : `Fill out any missing or empty playlist metadata fields (title, description, genre, vibe, useCase, djPersona, slug) based on the tracks and note below. Do not ask follow-up questions; return the playlist draft directly. Keep existing tracks (trackChange: "add", songQueries: [] unless the user note explicitly asks to add songs). Leave sourceUrl empty unless provided.\n${contextLines.join("\n")}`;

  const content = rawInstruction.slice(0, MAX_PROMPT_CHARS);
  const messages: Array<{ role: "user"; content: string }> = [{ role: "user", content }];

  const tracksForDraft = mode === "regenerate" ? manualTracks : snapshot.tracks;
  const hasAnyMetadata = Boolean(
    snapshot.title.trim() ||
      snapshot.description.trim() ||
      trimmedCreators.length > 0 ||
      snapshot.genre.trim() ||
      snapshot.sourceUrl.trim() ||
      snapshot.vibe.trim() ||
      snapshot.useCase.trim() ||
      snapshot.djPersona.trim() ||
      snapshot.slug.trim()
  );

  if (!hasAnyMetadata && tracksForDraft.length === 0) {
    return { messages, previousDraft: null };
  }

  const baseDraft: CompactPreviousDraft = {
    ...(snapshot.title.trim() ? { title: snapshot.title.trim().slice(0, 160) } : {}),
    ...(snapshot.description.trim() ? { description: snapshot.description.trim().slice(0, 1000) } : {}),
    ...(trimmedCreators.length ? { creators: trimmedCreators } : {}),
    ...(snapshot.genre.trim() ? { genre: snapshot.genre.trim().slice(0, 80) } : {}),
    ...(snapshot.sourceUrl.trim() ? { sourceUrl: snapshot.sourceUrl.trim().slice(0, 2048) } : {}),
    ...(snapshot.vibe.trim() ? { vibe: snapshot.vibe.trim().slice(0, 160) } : {}),
    ...(snapshot.useCase.trim() ? { useCase: snapshot.useCase.trim().slice(0, 160) } : {}),
    ...(snapshot.djPersona.trim() ? { djPersona: snapshot.djPersona.trim().slice(0, 80) } : {}),
    ...(snapshot.slug.trim() ? { slug: snapshot.slug.trim().slice(0, 80) } : {}),
  };

  const validTracks = tracksForDraft
    .filter((track) => track.title.trim() && track.artist.trim())
    .slice(0, 100);

  // Stage 1: compact tracks with optional year & short youtubeUrl.
  let previousDraft: CompactPreviousDraft = {
    ...baseDraft,
    ...(validTracks.length > 0
      ? { tracks: validTracks.map((track) => compactTrack(track, true)) }
      : {}),
  };

  const payloadSize = (draft: CompactPreviousDraft) =>
    JSON.stringify({ messages, previousDraft: draft }).length;

  // Stage 2: strip optional year and youtubeUrl if still over budget.
  if (payloadSize(previousDraft) > MAX_AI_REQUEST_CHARS && validTracks.length > 0) {
    previousDraft = {
      ...baseDraft,
      tracks: validTracks.map((track) => compactTrack(track, false)),
    };
  }

  // Stage 3: truncate verbose metadata fields and trim tracks from the end if needed.
  if (payloadSize(previousDraft) > MAX_AI_REQUEST_CHARS) {
    const trimmedDraft: CompactPreviousDraft = {
      ...previousDraft,
      ...(previousDraft.description ? { description: previousDraft.description.slice(0, 300) } : {}),
      ...(previousDraft.sourceUrl ? { sourceUrl: previousDraft.sourceUrl.slice(0, 256) } : {}),
    };
    const compactTracks = trimmedDraft.tracks ? [...trimmedDraft.tracks] : [];
    while (compactTracks.length > 0 && payloadSize({ ...trimmedDraft, tracks: compactTracks }) > MAX_AI_REQUEST_CHARS) {
      compactTracks.pop();
    }
    previousDraft = {
      ...trimmedDraft,
      ...(compactTracks.length > 0 ? { tracks: compactTracks } : {}),
    };
    if (compactTracks.length === 0) {
      delete previousDraft.tracks;
    }
  }

  return { messages, previousDraft };
}

export function mergeAiDraftIntoEditorState(params: {
  live: EditorFormSnapshot;
  manualFields: ReadonlySet<EditableMetadataField>;
  inFlightEditedFields?: ReadonlySet<EditableMetadataField>;
  nextDraft: MixInput;
  mappedTracks: EditorFormTrack[];
  mode: EditorAiMode;
}): {
  nextValues: Partial<Record<EditableMetadataField, string>>;
  nextTracks: EditorFormTrack[];
  filledFieldCount: number;
  addedTrackCount: number;
  replacedAiTrackCount: number;
} {
  const { live, manualFields, inFlightEditedFields, nextDraft, mappedTracks, mode } = params;
  const nextValues: Partial<Record<EditableMetadataField, string>> = {};
  let filledFieldCount = 0;

  const candidateValues: Record<EditableMetadataField, string> = {
    title: nextDraft.title?.trim() ?? "",
    description: nextDraft.description?.trim() ?? "",
    genre: nextDraft.genre?.trim() ?? "",
    vibe: nextDraft.vibe?.trim() ?? "",
    useCase: nextDraft.useCase?.trim() ?? "",
    slug: nextDraft.slug?.trim() ?? "",
    creators: nextDraft.creators?.map((name) => name.trim()).filter(Boolean).join(", ") ?? "",
    djPersona: nextDraft.djPersona?.trim() ?? "",
  };

  (Object.keys(candidateValues) as EditableMetadataField[]).forEach((field) => {
    if (inFlightEditedFields?.has(field)) return;
    const incoming = candidateValues[field];
    if (!incoming) return;
    const current = live[field].trim();

    if (mode === "fill") {
      const canFill =
        field === "djPersona"
          ? !manualFields.has("djPersona") && (!current || current === "Velvet Static")
          : !current;
      if (canFill && incoming !== current) {
        nextValues[field] = incoming;
        filledFieldCount += 1;
      }
      return;
    }

    // Regenerate mode: refresh any non-manual field with a non-empty incoming value.
    if (!manualFields.has(field) && incoming !== current) {
      nextValues[field] = incoming;
      filledFieldCount += 1;
    }
  });

  const { nextTracks, addedTrackCount, replacedAiTrackCount } = mergeTracksForEditor(
    live.tracks,
    mappedTracks,
    mode
  );

  return {
    nextValues,
    nextTracks,
    filledFieldCount,
    addedTrackCount,
    replacedAiTrackCount,
  };
}

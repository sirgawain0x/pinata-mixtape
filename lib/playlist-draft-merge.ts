import { slugifyMixTitle } from "./playlist-details";
import { inferAssistantTrackEmbed } from "./song-playback";
import type { MixInput, TrackInput } from "./mixtapes";

export type PlaylistTrackChange = "add" | "remove" | "replace";

function uniqueRecordingIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function previousRecordingIds(previous: Partial<MixInput> | null | undefined): string[] {
  return uniqueRecordingIds(
    (previous?.tracks ?? []).map((track) => track.musicbrainzId ?? "").filter(Boolean)
  );
}

export function applyPlaylistTrackChange(
  previous: Partial<MixInput> | null | undefined,
  trackChange: PlaylistTrackChange,
  recordingIds: string[],
  removeRecordingIds: string[]
): string[] {
  const prevIds = previousRecordingIds(previous);
  const nextIds = uniqueRecordingIds(recordingIds);
  const removeIds = new Set(uniqueRecordingIds(removeRecordingIds));

  if (!prevIds.length) return nextIds;

  switch (trackChange) {
    case "add":
      return uniqueRecordingIds([...prevIds, ...nextIds]);
    case "remove":
      return prevIds.filter((id) => !removeIds.has(id));
    case "replace":
      return uniqueRecordingIds([...nextIds, ...prevIds]).filter((id) => !removeIds.has(id));
    default: {
      const _exhaustive: never = trackChange;
      return _exhaustive;
    }
  }
}

function trackByRecordingId(tracks: TrackInput[]): Map<string, TrackInput> {
  const map = new Map<string, TrackInput>();
  for (const track of tracks) {
    const id = track.musicbrainzId?.trim();
    if (id) map.set(id, track);
  }
  return map;
}

export function applyAssistantEmbedsToTracks(tracks: TrackInput[]): TrackInput[] {
  return tracks.map((track) => {
    const embed = inferAssistantTrackEmbed(track.listenUrl, track.youtubeUrl);
    return {
      ...track,
      embedSourceKind: embed.embedSourceKind,
      embedIframeUrl: embed.embedIframeUrl,
      youtubeUrl: embed.youtubeUrl || track.youtubeUrl,
    };
  });
}

export function mergePlaylistDraft(
  previous: Partial<MixInput> | null | undefined,
  next: MixInput,
  recordingIds: string[],
  options?: { defaultCreatorName?: string }
): MixInput {
  const previousTracks = previous?.tracks ?? [];
  const nextTracks = next.tracks ?? [];
  const byId = new Map([...trackByRecordingId(previousTracks), ...trackByRecordingId(nextTracks)]);
  const tracks = applyAssistantEmbedsToTracks(
    recordingIds.flatMap((id) => {
      const track = byId.get(id);
      return track ? [track] : [];
    })
  );
  const title = next.title?.trim() || previous?.title?.trim() || next.title;
  const nextCreators = next.creators?.map((name) => name.trim()).filter(Boolean) ?? [];
  const previousCreators = previous?.creators?.map((name) => name.trim()).filter(Boolean) ?? [];
  const defaultCreator = options?.defaultCreatorName?.trim();
  const creators = nextCreators.length
    ? nextCreators
    : previousCreators.length
      ? previousCreators
      : defaultCreator
        ? [defaultCreator]
        : [];
  const vibe = next.vibe?.trim() || previous?.vibe || "";
  const useCase = next.useCase?.trim() || previous?.useCase || "";
  const djPersona = next.djPersona?.trim() || previous?.djPersona || "";
  const rawSlug = next.slug?.trim() || previous?.slug?.trim() || "";
  const slug = rawSlug ? slugifyMixTitle(rawSlug) : title?.trim() ? slugifyMixTitle(title) : "";
  return {
    ...next,
    title,
    description: next.description?.trim() || previous?.description || "",
    genre: next.genre?.trim() || previous?.genre || "",
    sourceUrl: next.sourceUrl?.trim() || previous?.sourceUrl || "",
    vibe,
    useCase,
    djPersona,
    slug,
    creators,
    tracks,
  };
}

import { youtubeVideoId } from "./youtube";

export type StationSegment = {
  id: number;
  position: number;
  kind: "music" | "voice" | "upload" | "text" | "podcast";
  title: string;
  body: string;
  audioCid: string;
  audioUrl: string;
  durationSeconds: number | null;
  song?: {
    title: string;
    artist: string;
    youtubeUrl: string;
    embedSourceKind?: string;
    embedIframeUrl?: string;
  } | null;
};

/** Extract the playable YouTube video ID from a music segment, ignoring playlist params like `&list=RD...`. */
export function getSegmentYoutubeVideoId(segment: StationSegment | null): string {
  if (!segment || segment.kind !== "music" || !segment.song?.youtubeUrl) return "";
  return youtubeVideoId(segment.song.youtubeUrl);
}

/** True when a segment can be played back in the 24/7 station queue. */
export function isStationSegmentPlayable(segment: StationSegment): boolean {
  if (segment.kind === "music") {
    if (getSegmentYoutubeVideoId(segment)) return true;
    if (segment.song?.embedSourceKind === "iframe_allowed" && segment.song.embedIframeUrl) return true;
    if (segment.audioUrl) return true;
    return false;
  }
  // Keep text cards in rotation even when narration audio is missing.
  if (segment.kind === "text") return Boolean(segment.body?.trim()) || Boolean(segment.audioUrl);
  return Boolean(segment.audioUrl);
}

/** Advance continuously through a station queue, wrapping back to index 0 after the final track. */
export function nextStationIndex(currentIndex: number, queueLength: number): number {
  if (queueLength <= 0) return 0;
  return (Math.max(0, currentIndex) + 1) % queueLength;
}

/** Step backward continuously through a station queue, wrapping to the last track from index 0. */
export function prevStationIndex(currentIndex: number, queueLength: number): number {
  if (queueLength <= 0) return 0;
  const clamped = ((Math.max(0, currentIndex) % queueLength) + queueLength) % queueLength;
  return (clamped - 1 + queueLength) % queueLength;
}

/**
 * Circuit breaker for error auto-skipping: keep skipping unavailable tracks
 * until every item in the queue has failed consecutively.
 */
export function shouldContinueAfterError(consecutiveErrors: number, queueLength: number): boolean {
  return queueLength > 1 && consecutiveErrors < queueLength;
}

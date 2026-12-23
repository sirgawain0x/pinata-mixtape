import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getSong } from "../../../../lib/mixtapes";
import { resolvePlaybackSource } from "../../../../lib/song-playback";
import {
  getStationByHandle,
  listStationSegments,
  materializeSeedMixIfEmpty,
} from "../../../../lib/stations";
import {
  isLegacyStreamingUrl,
  trackUsesOnlyLegacyStreamingSources,
} from "../../../../lib/track-playback-policy";
import { youtubeVideoId } from "../../../../lib/youtube";
import MixtapeEmbedResize from "../../../components/MixtapeEmbedResize";
import StationPlayer from "../../../components/StationPlayer";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ handle: string }> };

async function requestOrigin(): Promise<string> {
  const h = await headers();
  const host = (h.get("x-forwarded-host") ?? h.get("host"))?.split(",")[0]?.trim();
  if (!host) return "";
  const rawProto = h.get("x-forwarded-proto");
  const proto =
    rawProto
      ?.split(",")[0]
      ?.trim()
      .replace(/\/$/, "") ||
    (process.env.NODE_ENV === "production" ? "https" : "http");
  if (proto !== "http" && proto !== "https") return "";
  return `${proto}://${host}`;
}

export default async function EmbedStationPage({ params }: PageProps) {
  const { handle } = await params;
  const [embedOrigin, station] = await Promise.all([
    requestOrigin(),
    getStationByHandle(handle),
  ]);

  if (!station || !station.isPublic) notFound();

  await materializeSeedMixIfEmpty(station.id);
  const rawSegments = await listStationSegments(station.id);
  const segments = (
    await Promise.all(
      rawSegments.map(async (segment) => {
        const song = segment.songId ? await getSong(segment.songId) : null;
        const playback = song ? resolvePlaybackSource(song) : undefined;
        const audioUrl =
          segment.audioUrl || (playback?.kind === "pinata" ? playback.audioUrl : "") || "";
        if (
          segment.kind === "music" &&
          song &&
          !audioUrl &&
          trackUsesOnlyLegacyStreamingSources(song)
        ) {
          return null;
        }
        return {
          id: segment.id,
          position: segment.position,
          kind: segment.kind,
          title: segment.title,
          body: segment.body,
          audioCid: segment.audioCid,
          audioUrl,
          durationSeconds: segment.durationSeconds,
          song: song
            ? {
                title: song.title,
                artist: song.artist,
                youtubeUrl: youtubeVideoId(song.youtubeUrl)
                  ? song.youtubeUrl
                  : youtubeVideoId(song.listenUrl)
                    ? song.listenUrl
                    : "",
                embedSourceKind: song.embedSourceKind,
                embedIframeUrl: isLegacyStreamingUrl(song.embedIframeUrl)
                  ? ""
                  : song.embedIframeUrl,
              }
            : null,
        };
      })
    )
  ).filter((segment) => segment !== null);

  return (
    <main className="mixtape-ui mt-embed-shell">
      <MixtapeEmbedResize />
      <div className="mt-section-heading mt-embed-topbar">
        <span className="mt-kicker">{station.name} · @{station.handle}</span>
        <a href={`/app/s/${station.handle}`} target="_blank" rel="noopener noreferrer">
          Open on Mixtape ↗
        </a>
      </div>
      <StationPlayer
        stationName={station.name}
        segments={segments}
        embedOrigin={embedOrigin}
        autoStart={false}
      />
    </main>
  );
}

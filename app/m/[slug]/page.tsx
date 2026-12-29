import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { getCurrentCreator } from "../../../lib/auth";
import { canViewMix } from "../../../lib/mixtape-access";
import { appAbsoluteUrl, resolveOgImageUrl, serializeJsonLd } from "../../../lib/seo";
import { resolveMixCoverDisplayUrl } from "../../../lib/mixtape-cover/cover-url";
import MixtapePageFrame from "../../components/MixtapePageFrame";
import PlaylistDetail from "../../components/PlaylistDetail";
import { getMixBySlug } from "../../../lib/mixtapes";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ view?: string }>;
};

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const mix = await getMixBySlug(slug);
  if (!mix || !mix.isPublic) {
    return { title: "Mixtape not found" };
  }
  const title = `${mix.title} · Mixtape`;
  const description = mix.description || mix.shareNote || `A curated mixtape with ${mix.tracks.length} tracks.`;
  const url = appAbsoluteUrl(`m/${mix.slug}`);
  const ogImage = resolveOgImageUrl(resolveMixCoverDisplayUrl(mix.coverUrl));
  return {
    title,
    description,
    alternates: {
      canonical: url
    },
    openGraph: {
      type: "music.playlist",
      siteName: "Creative Mixtape",
      url,
      title,
      description,
      images: [{ url: ogImage, width: 1200, height: 630, alt: mix.title }]
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [ogImage]
    }
  };
}

export default async function PublicMixPage({ params, searchParams }: PageProps) {
  const [{ slug }, query] = await Promise.all([
    params,
    searchParams ? searchParams : Promise.resolve(undefined)
  ]);
  if (query?.view === "tv" || query?.view === "broadcast") {
    redirect(`/m/${encodeURIComponent(slug)}/tv`);
  }
  const [mix, creator] = await Promise.all([getMixBySlug(slug), getCurrentCreator()]);

  if (!mix || !canViewMix(mix, creator?.id ?? null)) {
    return (
      <MixtapePageFrame>
        <section className="mt-empty mt-missing">
          <h1>Mixtape not found</h1>
          <p>This tape is private or does not exist.</p>
          <Link className="mt-primary" href="/">Browse Mixtape</Link>
        </section>
      </MixtapePageFrame>
    );
  }

  const playlistJsonLd = {
    "@context": "https://schema.org",
    "@type": "MusicPlaylist",
    name: mix.title,
    description: mix.description || mix.shareNote || `A curated mixtape with ${mix.tracks.length} tracks.`,
    url: appAbsoluteUrl(`m/${mix.slug}`),
    numTracks: mix.tracks.length,
    track: mix.tracks.slice(0, 50).map((track) => ({
      "@type": "MusicRecording",
      name: track.title,
      byArtist: { "@type": "MusicGroup", name: track.artist }
    }))
  };

  return (
    <MixtapePageFrame>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(playlistJsonLd) }}
      />
      <PlaylistDetail mix={mix} trackIndex={0} canEdit={false} signedIn={Boolean(creator)} />
    </MixtapePageFrame>
  );
}

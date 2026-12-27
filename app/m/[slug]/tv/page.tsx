import Link from "next/link";
import type { Metadata } from "next";
import { getCurrentCreator } from "../../../../lib/auth";
import { canViewMix } from "../../../../lib/mixtape-access";
import { getMixBySlug, listMixMoments } from "../../../../lib/mixtapes";
import { appAbsoluteUrl, defaultOgImageUrl } from "../../../../lib/seo";
import MixtapePageFrame from "../../../components/MixtapePageFrame";
import PartyTvDeck from "../../../components/PartyTvDeck";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const mix = await getMixBySlug(slug);
  if (!mix || !mix.isPublic) {
    return { title: "TV Party Mode" };
  }
  const title = `${mix.title} · TV Party Mode`;
  const description = mix.description || mix.shareNote || `Play ${mix.title} on a TV or big screen.`;
  const url = appAbsoluteUrl(`m/${mix.slug}/tv`);
  const ogImage = defaultOgImageUrl();
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: "music.playlist",
      siteName: "Creative Mixtape",
      url,
      title,
      description,
      images: [{ url: ogImage, width: 1200, height: 630, alt: mix.title }]
    }
  };
}

export default async function PublicMixTvPage({ params }: PageProps) {
  const { slug } = await params;
  const [mix, creator, moments] = await Promise.all([
    getMixBySlug(slug),
    getCurrentCreator(),
    listMixMoments(1)
  ]);

  if (!mix || !canViewMix(mix, creator?.id ?? null)) {
    return (
      <MixtapePageFrame>
        <section className="mt-empty mt-missing">
          <h1>Mixtape not found</h1>
          <p>This tape is private or does not exist.</p>
          <Link className="mt-primary" href="/">
            Browse Mixtape
          </Link>
        </section>
      </MixtapePageFrame>
    );
  }

  return (
    <PartyTvDeck
      backHref={`/m/${mix.slug}`}
      initialMoments={moments}
      mix={mix}
    />
  );
}

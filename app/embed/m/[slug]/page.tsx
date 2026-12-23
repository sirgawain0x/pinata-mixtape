import { notFound } from "next/navigation";
import { getMixBySlug } from "../../../../lib/mixtapes";
import MixtapeEmbedResize from "../../../components/MixtapeEmbedResize";
import PlaylistDetail from "../../../components/PlaylistDetail";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ slug: string }> };

export default async function EmbedMixBySlugPage({ params }: PageProps) {
  const { slug } = await params;
  const mix = await getMixBySlug(slug);
  if (!mix || !mix.isPublic) notFound();

  return (
    <main className="mixtape-ui mt-embed-shell">
      <MixtapeEmbedResize />
      <PlaylistDetail mix={mix} trackIndex={0} canEdit={false} signedIn={false} embedded />
    </main>
  );
}

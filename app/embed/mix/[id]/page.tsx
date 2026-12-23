import { notFound } from "next/navigation";
import { getMix } from "../../../../lib/mixtapes";
import MixtapeEmbedResize from "../../../components/MixtapeEmbedResize";
import PlaylistDetail from "../../../components/PlaylistDetail";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ id: string }> };

export default async function EmbedMixByIdPage({ params }: PageProps) {
  const { id } = await params;
  const numericId = Number(id);
  if (!Number.isSafeInteger(numericId) || numericId < 1) notFound();

  const mix = await getMix(numericId);
  if (!mix || !mix.isPublic) notFound();

  return (
    <main className="mixtape-ui mt-embed-shell">
      <MixtapeEmbedResize />
      <PlaylistDetail mix={mix} trackIndex={0} canEdit={false} signedIn={false} embedded />
    </main>
  );
}

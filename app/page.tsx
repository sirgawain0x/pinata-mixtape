import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import MixtapeApp from "./mixtape-app";
import MixtapeHome from "./components/MixtapeHome";
import PartyTvDeck from "./components/PartyTvDeck";
import { getCurrentCreator } from "../lib/auth";
import { appAbsoluteUrl } from "../lib/seo";
import { mixtapeAdminToken } from "../lib/mixtape-write";
import { getMix, listMixMoments, listMixes, listSongs, seedMixes, seedMixMoments } from "../lib/mixtapes";
import { getCreator, listStations } from "../lib/stations";

export function generateMetadata(): Metadata {
  return {
    alternates: {
      canonical: appAbsoluteUrl()
    }
  };
}

type HomePageProps = {
  searchParams?: Promise<{ mix?: string; editor?: string; view?: string; song?: string; page?: string; creator?: string }>;
};

export default async function HomePage({ searchParams }: HomePageProps) {
  const params = searchParams ? await searchParams : undefined;
  const initialSelectedId = params?.mix ? Number(params.mix) : null;
  const creator = await getCurrentCreator();

  if (!creator) {
    if (params?.view === "broadcast" && Number.isSafeInteger(initialSelectedId) && (initialSelectedId ?? 0) > 0) {
      await seedMixes();
      await seedMixMoments();
      const [mix, moments] = await Promise.all([
        getMix(initialSelectedId!),
        listMixMoments(1)
      ]);
      if (mix && mix.isPublic) {
        return (
          <PartyTvDeck
            backHref={mix.slug ? `/m/${mix.slug}` : "/"}
            initialMoments={moments}
            mix={mix}
          />
        );
      }
      redirect("/");
    }
    if (params?.page === "me" || params?.editor === "new" || params?.view === "studio" || params?.view === "broadcast") {
      redirect("/");
    }
    if (params?.song) {
      const songId = Number(params.song);
      redirect(Number.isSafeInteger(songId) && songId > 0 ? `/songs/${songId}` : "/");
    }
  }

  await seedMixes();
  await seedMixMoments();
  if (params?.view !== "broadcast" && params?.view !== "studio" && !params?.song) {
    const [mixes, stations, profile] = await Promise.all([
      listMixes("", { publicOnly: !creator, viewerCreatorId: creator?.id ?? null, excludeEmpty: !creator }),
      listStations({ publicOnly: true }),
      params?.page === "profile" && Number.isSafeInteger(Number(params.creator)) && Number(params.creator) > 0
        ? getCreator(Number(params.creator)) : null
    ]);
    if (params?.mix && !mixes.some((mix) => mix.id === Number(params.mix))) notFound();
    return <MixtapeHome initialMixes={mixes} initialStations={stations} allowUnownedEditing={!mixtapeAdminToken()}
      initialCreator={creator ? { id: creator.id, walletAddress: creator.walletAddress, displayName: creator.displayName, avatarUrl: creator.avatarUrl, bio: creator.bio, meTokenAddress: creator.meTokenAddress } : null}
      profileCreator={profile ? { id: profile.id, displayName: profile.displayName, avatarUrl: profile.avatarUrl, bio: profile.bio } : null}/>;
  }

  return (
    <MixtapeApp
      initialMixes={await listMixes("", {
        publicOnly: !creator,
        viewerCreatorId: creator?.id ?? null
      })}
      initialMoments={await listMixMoments(12)}
      initialSongs={await listSongs("", 8)}
      initialStations={await listStations({ publicOnly: true })}
      initialSelectedId={Number.isFinite(initialSelectedId) ? initialSelectedId : null}
      initialCreator={
        creator
          ? {
              id: creator.id,
              walletAddress: creator.walletAddress,
              displayName: creator.displayName
            }
          : null
      }
    />
  );
}

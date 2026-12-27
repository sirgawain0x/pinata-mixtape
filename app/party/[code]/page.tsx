import type { Metadata } from "next";
import PartyRemoteClient from "../../components/PartyRemoteClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "TV Remote Control",
  description: "Control a paired Creative Mixtape TV session from your phone."
};

type PageProps = {
  params: Promise<{ code: string }>;
};

export default async function PartyRemotePage({ params }: PageProps) {
  const { code } = await params;
  return <PartyRemoteClient code={code} />;
}

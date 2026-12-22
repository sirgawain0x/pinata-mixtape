import { redirect } from "next/navigation";
import { getCurrentCreator } from "../../lib/auth";
import { listStations } from "../../lib/stations";
import DashboardClient from "./dashboard-client";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const creator = await getCurrentCreator();
  if (!creator) redirect("/");

  const stations = await listStations({ creatorId: creator.id });
  return <DashboardClient creator={creator} initialStations={stations} />;
}

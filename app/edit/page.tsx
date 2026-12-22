import { redirect } from "next/navigation";
import { getCurrentCreator } from "../../lib/auth";

export const dynamic = "force-dynamic";

export default async function MixEditLandingPage() {
  const creator = await getCurrentCreator();
  if (!creator) redirect("/");

  redirect("/?editor=new");
}

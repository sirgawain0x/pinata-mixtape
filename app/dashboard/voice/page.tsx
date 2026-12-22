import { redirect } from "next/navigation";
import { getCurrentCreator } from "../../../lib/auth";
import { listVoiceClones } from "../../../lib/stations";
import { isMosiConfigured } from "../../../lib/tts/mosi";
import VoiceClient from "./voice-client";

export const dynamic = "force-dynamic";

export default async function VoicePage() {
  const creator = await getCurrentCreator();
  if (!creator) redirect("/");

  const clones = await listVoiceClones(creator.id);
  return <VoiceClient creator={creator} initialClones={clones} mosiAvailable={isMosiConfigured()} />;
}

import { resolveOptionalCoverCreator } from "../../../../lib/mixtape-cover/auth";
import {
  getPublicCoverConfig,
  isCoverEmergencyOffEnv,
  isCoverFeatureEnabled,
  isCoverPilotMode,
  isCoverWalletAllowed,
  parseAllowedCoverWallets,
  resolveActiveCoverChainId
} from "../../../../lib/mixtape-cover/config";
import {
  getCoverPilotUsage,
  isCoverEmergencyOffInDb
} from "../../../../lib/mixtape-cover/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  if (!isCoverFeatureEnabled() || isCoverEmergencyOffEnv()) {
    return Response.json(getPublicCoverConfig(), {
      headers: { "Cache-Control": "no-store" }
    });
  }

  let emergencyOffInDb = false;
  try {
    emergencyOffInDb = await isCoverEmergencyOffInDb();
  } catch {
    // Fail closed if DB emergency switch state cannot be read.
    return Response.json(
      getPublicCoverConfig({ emergencyOffInDb: true }),
      { headers: { "Cache-Control": "no-store" } }
    );
  }
  if (emergencyOffInDb) {
    return Response.json(
      getPublicCoverConfig({ emergencyOffInDb: true }),
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const targetChainId = resolveActiveCoverChainId();
  let needsWalletCheck = false;
  try {
    const pilotMode = isCoverPilotMode(targetChainId);
    const allowlist = parseAllowedCoverWallets();
    needsWalletCheck = pilotMode || allowlist.configured;
  } catch {
    return Response.json(getPublicCoverConfig(), {
      headers: { "Cache-Control": "no-store" }
    });
  }

  let walletAddress: string | null = null;
  if (needsWalletCheck) {
    const auth = await resolveOptionalCoverCreator(request);
    walletAddress = auth?.walletAddress ?? null;
    if (!walletAddress || !isCoverWalletAllowed(walletAddress, targetChainId)) {
      return Response.json(
        getPublicCoverConfig({ walletAddress: null }),
        { headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  let usage: { paidJobsCount: number; geminiCallsCount: number } | undefined;
  try {
    const pilotUsage = await getCoverPilotUsage(targetChainId);
    usage = {
      paidJobsCount: pilotUsage.paidJobsCount,
      geminiCallsCount: pilotUsage.geminiCallsCount
    };
  } catch {
    usage = undefined;
  }

  return Response.json(
    getPublicCoverConfig({ walletAddress, usage }),
    { headers: { "Cache-Control": "no-store" } }
  );
}

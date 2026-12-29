import { errorStatusAndPayload, resolveCoverCreator } from "../../../../lib/mixtape-cover/auth";
import { resolveActiveCoverChainId } from "../../../../lib/mixtape-cover/config";
import {
  listRecoverableCoverJobs,
  toCoverJobSummary
} from "../../../../lib/mixtape-cover/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const auth = await resolveCoverCreator(request);
    const chainId = resolveActiveCoverChainId();
    const nowMs = Date.now();
    const rows = await listRecoverableCoverJobs(auth.walletAddress, chainId, nowMs);
    return Response.json(
      { jobs: rows.map((row) => toCoverJobSummary(row, nowMs)) },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    const { status, body } = errorStatusAndPayload(error, "Unable to load recoverable cover jobs.");
    return Response.json(body, { status });
  }
}

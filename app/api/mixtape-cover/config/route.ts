import { getPublicCoverConfig } from "../../../../lib/mixtape-cover/config";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return Response.json(getPublicCoverConfig(), {
    headers: { "Cache-Control": "no-store" }
  });
}

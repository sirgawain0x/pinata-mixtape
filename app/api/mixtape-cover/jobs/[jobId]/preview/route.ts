import { errorStatusAndPayload, resolveCoverCreator } from "../../../../../../lib/mixtape-cover/auth";
import {
  assertCoverWalletAllowed,
  resolveActiveCoverChainId
} from "../../../../../../lib/mixtape-cover/config";
import {
  assertCoverRuntimeEnabled,
  getCoverDraftForWallet
} from "../../../../../../lib/mixtape-cover/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = {
  params: Promise<{ jobId: string }>;
};

export async function GET(request: Request, context: Context) {
  try {
    await assertCoverRuntimeEnabled();
    const auth = await resolveCoverCreator(request);
    const { jobId } = await context.params;
    const draft = await getCoverDraftForWallet(jobId, auth.walletAddress);
    assertCoverWalletAllowed(
      auth.walletAddress,
      draft?.chain_id ?? resolveActiveCoverChainId()
    );
    if (!draft) {
      return Response.json(
        { error: "Cover preview not found.", code: "DRAFT_NOT_FOUND" },
        { status: 404 }
      );
    }

    const bytes = Buffer.from(draft.image_base64, "base64");
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": draft.mime_type || "image/jpeg",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff"
      }
    });
  } catch (error) {
    const { status, body } = errorStatusAndPayload(error, "Unable to load cover preview.");
    return Response.json(body, { status });
  }
}

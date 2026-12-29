import {
  getServerAlchemyRpcUrl,
  getServerAlchemyUpstreamHeaders,
  isSameOriginBrowserRequest,
  PUBLIC_RPC_ALLOWED_METHODS,
  validateJsonRpcMethods
} from "../../../../lib/alchemy-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 32_768;
const UPSTREAM_TIMEOUT_MS = 20_000;

export async function POST(request: Request) {
  if (!isSameOriginBrowserRequest(request)) {
    return Response.json(
      { error: "Cross-origin RPC requests are not allowed." },
      { status: 403, headers: { "Cache-Control": "no-store" } }
    );
  }

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) {
    return Response.json(
      { error: "Request body too large." },
      { status: 413, headers: { "Cache-Control": "no-store" } }
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json(
      { error: "Invalid JSON body." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const validation = validateJsonRpcMethods(payload, PUBLIC_RPC_ALLOWED_METHODS, 10);
  if (!validation.ok) {
    return Response.json(
      { error: validation.error },
      { status: validation.status, headers: { "Cache-Control": "no-store" } }
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(getServerAlchemyRpcUrl(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...getServerAlchemyUpstreamHeaders(request)
      },
      body: rawBody,
      cache: "no-store",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch (error) {
    console.error("[alchemy-rpc-proxy] fetch failed", {
      name: error instanceof Error ? error.name : "Error"
    });
    return Response.json(
      { error: "RPC request failed." },
      { status: 502, headers: { "Cache-Control": "no-store" } }
    );
  }

  const text = await upstream.text();
  if (!upstream.ok) {
    console.error("[alchemy-rpc-proxy] upstream error", {
      status: upstream.status
    });
  }

  const trimmed = text.trim();
  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksJson) {
    return new Response(text, {
      status: upstream.status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store"
      }
    });
  }

  return Response.json(
    { error: "RPC request failed." },
    {
      status: upstream.status >= 400 ? upstream.status : 502,
      headers: { "Cache-Control": "no-store" }
    }
  );
}

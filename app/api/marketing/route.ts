import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasAdFreeCookieHeader, stripAdSenseScript } from "../../../lib/ad-free";
import { marketingLandingHtml } from "../../../lib/seo";

/**
 * Serves the marketing landing HTML for Vercel.
 * Pinata/PM2 still serves the same file from server.js at `/`.
 * Root `/` is rewritten here via next.config (basePath: false).
 */
const landingHtml = readFileSync(join(process.cwd(), "landing", "index.html"), "utf8");

export function GET(request: Request) {
  const isAdFree = hasAdFreeCookieHeader(request.headers.get("cookie"));
  const baseHtml = marketingLandingHtml(landingHtml);
  const body = isAdFree ? stripAdSenseScript(baseHtml) : baseHtml;

  return new Response(body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": isAdFree ? "private, no-store" : "public, max-age=60",
      vary: "Cookie"
    }
  });
}

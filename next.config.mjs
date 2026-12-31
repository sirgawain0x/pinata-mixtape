/** @type {import('next').NextConfig} */
const defaultEmbedFrameHosts = [
  "https://www.youtube.com",
  "https://youtube.com",
  "https://www.youtube-nocookie.com",
  "https://tv.creativeplatform.xyz",
  "https://lvpr.tv",
  "https://open.spotify.com",
  "https://soundcloud.com",
  "https://w.soundcloud.com",
  "https://bandcamp.com",
  "https://music.apple.com",
  "https://embed.music.apple.com"
];

const privyAuthOrigin = (() => {
  const raw = process.env.NEXT_PUBLIC_PRIVY_AUTH_DOMAIN?.trim();
  if (!raw) return "https://privy.creativeplatform.xyz";
  try {
    return new URL(raw.startsWith("http") ? raw : `https://${raw}`).origin;
  } catch {
    return "https://privy.creativeplatform.xyz";
  }
})();

/** Alchemy Account Kit + Turnkey + Unified Privy (required for sign-in modal). */
const defaultAuthFrameHosts = [
  "https://auth.turnkey.com",
  "https://accounts.google.com",
  "https://auth.privy.io",
  "https://*.auth.privy.io",
  privyAuthOrigin,
  "https://hcaptcha.com",
  "https://*.hcaptcha.com",
  "https://newassets.hcaptcha.com"
];

const defaultAuthConnectHosts = [
  "https://api.g.alchemy.com",
  "https://*.g.alchemy.com",
  "https://auth.turnkey.com",
  "https://api.turnkey.com",
  "https://accounts.google.com",
  "https://oauth2.googleapis.com",
  "https://www.googleapis.com",
  "https://auth.privy.io",
  "https://*.auth.privy.io",
  privyAuthOrigin,
  "https://api.privy.io",
  "https://*.privy.io",
  "https://verify.walletconnect.com",
  "https://*.walletconnect.org",
  "wss://*.walletconnect.org",
  "https://relay.walletconnect.org",
  "https://explorer-api.walletconnect.com",
  "https://echo.walletconnect.com",
  "https://metamask-sdk.api.cx.metamask.io",
  "wss://metamask-sdk.api.cx.metamask.io",
  "https://hcaptcha.com",
  "https://*.hcaptcha.com",
  "https://newassets.hcaptcha.com"
];

/** Hosts allowed to execute scripts via script-src. Keep minimal to avoid XSS bypasses. */
const defaultScriptHosts = [
  "https://www.youtube.com",
  "https://s.ytimg.com",
  "https://auth.turnkey.com",
  "https://accounts.google.com",
  "https://auth.privy.io",
  "https://*.auth.privy.io",
  privyAuthOrigin,
  "https://hcaptcha.com",
  "https://*.hcaptcha.com",
  "https://newassets.hcaptcha.com"
];

/** Hosts allowed to load Google AdSense scripts, frames, beacons, and assets. */
const defaultAdSenseScriptHosts = [
  "https://pagead2.googlesyndication.com",
  "https://*.googlesyndication.com",
  "https://*.doubleclick.net",
  "https://*.adtrafficquality.google",
  "https://www.googleadservices.com",
  "https://www.google.com",
  "https://fundingchoicesmessages.google.com"
];

const defaultAdSenseFrameHosts = [
  "https://googleads.g.doubleclick.net",
  "https://*.doubleclick.net",
  "https://*.googlesyndication.com",
  "https://*.adtrafficquality.google",
  "https://www.google.com",
  "https://fundingchoicesmessages.google.com"
];

const defaultAdSenseConnectHosts = [
  "https://pagead2.googlesyndication.com",
  "https://*.googlesyndication.com",
  "https://*.doubleclick.net",
  "https://*.adtrafficquality.google",
  "https://www.google.com",
  "https://fundingchoicesmessages.google.com"
];

const defaultAdSenseImgHosts = [
  "https://www.gstatic.com",
  "https://*.gstatic.com"
];

/** Hosts allowed to load styles via style-src (hCaptcha injects inline stylesheet rules). */
const defaultStyleHosts = [
  "https://hcaptcha.com",
  "https://*.hcaptcha.com",
  "https://newassets.hcaptcha.com"
];

function mergeCspHosts(defaults, envKey) {
  const hosts = new Set(defaults);
  const raw = process.env[envKey]?.trim();
  if (!raw) return [...hosts];

  for (const entry of raw.split(/[\s,]+/)) {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) continue;
    if (
      trimmed.startsWith("https://") ||
      trimmed.startsWith("http://") ||
      trimmed.startsWith("wss://")
    ) {
      hosts.add(trimmed);
    } else {
      hosts.add(`https://${trimmed}`);
    }
  }
  return [...hosts];
}

function cspFrameHosts() {
  return mergeCspHosts(
    [...defaultEmbedFrameHosts, ...defaultAuthFrameHosts, ...defaultAdSenseFrameHosts],
    "MIXTAPE_EMBED_IFRAME_HOSTS"
  );
}

function cspConnectHosts() {
  return mergeCspHosts(
    [
      "https://livepeercdn.com",
      "https://livepeer.studio",
      "https://api.lens.xyz",
      "https://rpc.lens.xyz",
      "https://*.livepeercdn.com",
      ...defaultAuthConnectHosts,
      ...defaultAdSenseConnectHosts
    ],
    "MIXTAPE_CSP_CONNECT_HOSTS"
  );
}

function cspScriptHosts() {
  return mergeCspHosts([...defaultScriptHosts, ...defaultAdSenseScriptHosts], "MIXTAPE_CSP_SCRIPT_HOSTS");
}

function cspStyleHosts() {
  return mergeCspHosts(defaultStyleHosts, "MIXTAPE_CSP_STYLE_HOSTS");
}

function cspImgHosts() {
  const groveHosts = ["https://api.grove.storage"];
  for (const key of [
    "NEXT_PUBLIC_GROVE_ORIGIN",
    "MIXTAPE_COVER_SEPOLIA_GROVE_API_URL",
    "MIXTAPE_COVER_MAINNET_GROVE_API_URL"
  ]) {
    const raw = process.env[key]?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:") groveHosts.push(parsed.origin);
    } catch {
      // ignore invalid URL
    }
  }
  const imgHosts = new Set([
    ...cspFrameHosts(),
    ...cspConnectHosts(),
    ...defaultAdSenseImgHosts,
    ...groveHosts
  ]);
  return [...imgHosts];
}

const allFrameHosts = cspFrameHosts();
const allConnectHosts = cspConnectHosts();
const allScriptHosts = cspScriptHosts();
const allStyleHosts = cspStyleHosts();
const allImgHosts = cspImgHosts();
const allMediaHosts = mergeCspHosts([
  "https://livepeercdn.com",
  "https://*.livepeercdn.com",
  "https://gateway.pinata.cloud",
  ...(process.env.NEXT_PUBLIC_PINATA_GATEWAY ? [new URL(process.env.NEXT_PUBLIC_PINATA_GATEWAY).origin] : [])
], "MIXTAPE_CSP_MEDIA_HOSTS");

/**
 * Next.js forbids internal rewrites outside basePath (`/app`).
 * Root `/` must use an absolute http(s) destination.
 * @see https://nextjs.org/docs/messages/invalid-external-rewrite
 */
function absoluteOrigin() {
  const fromEnv =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.NEXT_PUBLIC_MARKETING_ORIGIN;
  if (fromEnv) {
    try {
      return new URL(fromEnv).origin;
    } catch {
      // fall through
    }
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL.replace(/^https?:\/\//, "")}`;
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/^https?:\/\//, "")}`;
  }
  return "https://mixtape.creativeplatform.xyz";
}

function marketingRewriteDestination() {
  return `${absoluteOrigin()}/app/api/marketing`;
}

function rootSeoRewrite(path) {
  return `${absoluteOrigin()}/app${path}`;
}

const nextConfig = {
  basePath: "/app",
  // Vercel does not run server.js, so `/` would 404 under basePath `/app`.
  // Proxy the domain root to the marketing HTML route (same file Pinata serves).
  async rewrites() {
    const destination = marketingRewriteDestination();
    return [
      {
        source: "/",
        destination,
        basePath: false
      },
      {
        source: "/index.html",
        destination,
        basePath: false
      },
      {
        source: "/robots.txt",
        destination: rootSeoRewrite("/robots.txt"),
        basePath: false
      },
      {
        source: "/sitemap.xml",
        destination: rootSeoRewrite("/sitemap.xml"),
        basePath: false
      },
      {
        source: "/favicon.ico",
        destination: rootSeoRewrite("/favicon.ico"),
        basePath: false
      },
      {
        source: "/favicon-16x16.png",
        destination: rootSeoRewrite("/favicon-16x16.png"),
        basePath: false
      },
      {
        source: "/favicon-32x32.png",
        destination: rootSeoRewrite("/favicon-32x32.png"),
        basePath: false
      },
      {
        source: "/apple-touch-icon.png",
        destination: rootSeoRewrite("/apple-touch-icon.png"),
        basePath: false
      },
      {
        source: "/og-image.jpg",
        destination: rootSeoRewrite("/og-image.jpg"),
        basePath: false
      },
      {
        source: "/manifest.webmanifest",
        destination: rootSeoRewrite("/manifest.webmanifest"),
        basePath: false
      },
      {
        source: "/sw.js",
        destination: rootSeoRewrite("/sw.js"),
        basePath: false
      },
      {
        source: "/llms.txt",
        destination: rootSeoRewrite("/llms.txt"),
        basePath: false
      },
      {
        source: "/icons/:path*",
        destination: rootSeoRewrite("/icons/:path*"),
        basePath: false
      },
      {
        source: "/ads.txt",
        destination: rootSeoRewrite("/ads.txt"),
        basePath: false
      }
    ];
  },
  async headers() {
    const baseDirectives = [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${allScriptHosts.join(" ")}`,
      `style-src 'self' 'unsafe-inline' ${allStyleHosts.join(" ")}`,
      `img-src 'self' blob: data: ${allImgHosts.join(" ")}`,
      `font-src 'self'`,
      `frame-src 'self' ${allFrameHosts.join(" ")}`,
      `media-src 'self' blob: ${allMediaHosts.join(" ")}`,
      `connect-src 'self' ${allConnectHosts.join(" ")}`
    ];
    const embedFrameAncestors =
      "frame-ancestors 'self' https://tv.creativeplatform.xyz https://*.creativeplatform.xyz http://localhost:3000 http://localhost:3001";
    return [
      {
        source: "/sw.js",
        headers: [
          { key: "Service-Worker-Allowed", value: "/" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Type", value: "application/javascript; charset=utf-8" }
        ]
      },
      {
        source: "/manifest.webmanifest",
        headers: [
          { key: "Content-Type", value: "application/manifest+json; charset=utf-8" }
        ]
      },
      {
        // Embeddable player/playlist/station routes for Creative TV (e.g. /chones)
        source: "/(embed|m|s)/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value: [...baseDirectives, embedFrameAncestors].join("; ")
          }
        ]
      },
      {
        // Keep wallet-app CSP on non-embed product routes; skip marketing HTML (needs CDNs).
        source: "/((?!api/marketing$|embed/|m/|s/).*)",
        headers: [
          {
            key: "Content-Security-Policy",
            value: [...baseDirectives, "frame-ancestors 'self'"].join("; ")
          }
        ]
      }
    ];
  },
  // kokoro-js loads voice .bin files via path relative to its dist/ folder; bundling breaks that (ENOENT under .next/server/voices).
  serverExternalPackages: ["kokoro-js", "onnxruntime-node"],
  // Kokoro is disabled on Vercel (see lib/tts/index.ts); keep ONNX stack out of serverless zips (250MB limit).
  outputFileTracingExcludes: {
    "*": [
      "node_modules/onnxruntime-node/**/*",
      "node_modules/kokoro-js/**/*",
      "node_modules/@huggingface/transformers/**/*",
      "node_modules/phonemizer/**/*"
    ]
  },
  webpack: (config) => {
    // viem 2.x's `ox` package uses a dynamic require for chain definitions
    // that webpack cannot statically analyze. The warning is harmless.
    config.ignoreWarnings = [
      ...(config.ignoreWarnings ?? []),
      { module: /node_modules\/ox\// }
    ];
    return config;
  }
};

export default nextConfig;

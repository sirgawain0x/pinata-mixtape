import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import { IBM_Plex_Sans, IBM_Plex_Mono, Space_Grotesk } from "next/font/google";
import "./globals.css";
import "./mixtape.css";
import { Providers } from "./providers";
import { AD_FREE_COOKIE_NAME } from "../lib/ad-free";
import { absoluteUrl, appAbsoluteUrl, defaultOgImageUrl, serializeJsonLd, siteOrigin } from "../lib/seo";

const body = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--plex" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: "400", variable: "--plex-mono" });
const headings = Space_Grotesk({ subsets: ["latin"], variable: "--grotesk" });

const SITE_DESCRIPTION =
  "Curate mixtapes, capture music taste, build timestamped track timelines, and share radio stations on Creative Mixtape.";

export const viewport: Viewport = {
  themeColor: "#0a0a0a",
  viewportFit: "cover",
};

export const metadata: Metadata = {
  metadataBase: new URL(siteOrigin()),
  title: {
    default: "Creative Mixtape — Share what moves you",
    template: "%s · Creative Mixtape",
  },
  description: SITE_DESCRIPTION,
  applicationName: "Creative Mixtape",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    title: "Mixtape",
    statusBarStyle: "black-translucent",
  },
  openGraph: {
    type: "website",
    siteName: "Creative Mixtape",
    url: appAbsoluteUrl(),
    title: "Creative Mixtape — Share what moves you",
    description: SITE_DESCRIPTION,
    images: [
      {
        url: defaultOgImageUrl(),
        width: 1200,
        height: 630,
        alt: "Creative Mixtape — Music curation and mixtape app",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Creative Mixtape — Share what moves you",
    description: SITE_DESCRIPTION,
    images: [defaultOgImageUrl()],
  },
};

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      name: "Creative Platform",
      url: "https://creativeplatform.xyz/",
      logo: defaultOgImageUrl(),
    },
    {
      "@type": "WebApplication",
      name: "Creative Mixtape",
      url: absoluteUrl("/"),
      applicationCategory: "MusicApplication",
      operatingSystem: "Web",
      description: SITE_DESCRIPTION,
      image: defaultOgImageUrl(),
    },
  ],
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const isAdFree = (await cookies()).get(AD_FREE_COOKIE_NAME)?.value === "1";

  return (
    <html lang="en" className={`${body.variable} ${mono.variable} ${headings.variable}`}>
      <head>
        <meta name="google-adsense-account" content="ca-pub-7793099436624372" />
        {!isAdFree ? (
          <script
            async
            src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-7793099436624372"
            crossOrigin="anonymous"
          />
        ) : null}
      </head>
      <body>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }}
        />
        <Providers>
          {children}
        </Providers>
      </body>
    </html>
  );
}

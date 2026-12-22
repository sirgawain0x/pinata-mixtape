import type { Metadata } from "next";
import { IBM_Plex_Sans, IBM_Plex_Mono, Space_Grotesk } from "next/font/google";
import "./globals.css";
import "./mixtape.css";
import { Providers } from "./providers";
import { siteOrigin } from "../lib/seo";

const body = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--plex" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: "400", variable: "--plex-mono" });
const headings = Space_Grotesk({ subsets: ["latin"], variable: "--grotesk" });

export const metadata: Metadata = {
  metadataBase: new URL(siteOrigin()),
  title: "Creative Mixtape",
  description: "A music mixtape app for curators and stations",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${body.variable} ${mono.variable} ${headings.variable}`}>
      <body>
        <Providers>
          {children}
        </Providers>
      </body>
    </html>
  );
}

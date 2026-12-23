/**
 * Consolidated Creative Platform Lens mainnet primitives.
 * Shared across Creative TV (`tv.creativeplatform.xyz`) and Mixtape (`mixtape.creativeplatform.xyz`).
 * Sponsorship remains unlinked until a verified sponsor contract is explicitly configured.
 */
export const CREATIVE_PLATFORM_LENS_DEFAULTS = {
  app: "0x3412C2509EeF4f9A133E6D3638B9B3c06fc30111",
  feed: "0x3c336f772167d789d8f781a7002c33451120D74D",
  graph: "0x2B36706E8E352a273c34D108A5854A55cb2302A6",
  namespace: "0x1E643F889D6eD970bADBD231C34F2C7C7105987A",
} as const;

export const MIXTAPE_LENS = {
  app:
    process.env.NEXT_PUBLIC_LENS_APP_ADDRESS?.trim() ||
    CREATIVE_PLATFORM_LENS_DEFAULTS.app,
  feed:
    process.env.NEXT_PUBLIC_LENS_FEED_ADDRESS?.trim() ||
    CREATIVE_PLATFORM_LENS_DEFAULTS.feed,
  graph:
    process.env.NEXT_PUBLIC_LENS_GRAPH_ADDRESS?.trim() ||
    CREATIVE_PLATFORM_LENS_DEFAULTS.graph,
  namespace:
    process.env.NEXT_PUBLIC_LENS_NAMESPACE_ADDRESS?.trim() ||
    CREATIVE_PLATFORM_LENS_DEFAULTS.namespace,
  sponsorship: null,
} as const;

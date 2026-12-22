# Creative Mixtape (pinata-mixtape) — Screen Spec Sheet for Devs
**Repo:** `sirgawain0x/pinata-mixtape` (prod branch)
**Deployed:** `https://mixtape.creativeplatform.xyz` (Vercel)
**Last Updated:** Dec 2026

---

## TL;DR

The landing page is static HTML. Next.js serves the product under `/app`. Anyone can browse public content. Playlist creation, My Page, studio, broadcast and dashboard routes require a creator session. Guest creation buttons open sign-in. Direct guest visits to private pages redirect home. POST `/app/api/mixes` requires a session and takes ownership from that session. Privy handles sign-in and the server verifies the session. The editor opens inside Home. Use the route table for implementation and the checklists as test targets, not evidence of a release.

## Audit and implementation plan

| Priority | Finding | Implementation and acceptance check |
|---|---|---|
| P0 | Landing used a generic disc and linked to Air | Use the 56 × 28 mark. The current product link and creation CTA open `/app`. |
| P0 | Home, dialogs and Privy forced light mode | Apply dark surfaces, green actions and the type families below. Keep cover art and playback hardware distinct. Check contrast with keyboard focus and hover. |
| P0 | Editor only offered arrow controls | Drag a track title to another row or use the named move buttons. The preview follows the song. Boundary controls disable at either end. Save and reload to verify order. |
| P0 | Missing shared route states | Show a loading status, a retry action on failure and a home link for missing content. Private mixes must not reveal metadata. |
| P1 | Dashboard and station URLs were incomplete | Verify signed-out gates, then use a test creator and station ID for management. Check a public listener separately. |
| P2 | Several capabilities have no matching screen | Treat user administration, a station directory under dashboard, station follows and direct song-to-mix actions as proposals pending a separate interaction design. |

## Screen inventory

Paths include the public base path. Internal Next links omit it. Source files are relative to `app/` unless indicated.

| URL | Entry point | Expected behavior |
|---|---|---|
| `/` | Repository `landing/index.html` via server.js or the marketing rewrite | Marketing, product navigation and creation CTA |
| `/app` | `page.tsx` → MixtapeHome | Public discovery, search, profile, creation and bottom navigation |
| `/app?mix=:id` | MixtapeHome → PlaylistDetail | Selected playlist with editing where permitted |
| `/app?view=studio` or `?view=broadcast` | `mixtape-app.tsx` | Alternate studio and broadcast views |
| `/app/edit` | `edit/page.tsx` | Signed-out visitors return home. Signed-in visitors go to `/app?editor=new` |
| `/app?editor=new` | PlaylistAssistant → MixtapeEditor | Requires a session. Start with a prompt or choose the manual form |
| `/app/m/:slug` | `m/[slug]/page.tsx` → PlaylistDetail | Public playback, share metadata or unavailable state |
| `/app/s/:handle` | `s/[handle]/page.tsx` → StationPlayer | Public programming, support, missing or unpublished state |
| `/app/songs/:id` | `songs/[id]/page.tsx` → SongPlayerShell | Metadata, playback and links to visible mixes |
| `/app/dashboard` | `dashboard/page.tsx` and dashboard-client | Creator tools and station management entry |
| `/app/dashboard/stations/:id` | `dashboard/stations/[id]/page.tsx` | Edit the selected station and its segments |
| `/app/dashboard/voice` | `dashboard/voice/page.tsx` | Voice settings |
| `/app/dashboard/admin/songs` | `dashboard/admin/songs/page.tsx` | Competition audio upload with write token |

## 🧩 KEY UI COMPONENTS (app/components/)

| Component | Screen(s) Used | Purpose |
|-----------|----------------|---------|
| `MixtapeHome.tsx` | `/app` | Main feed: my mixes, discover, stations |
| `MixtapeEditor.tsx` | `/app?editor=new` | Drag-drop editor, track search, timeline |
| `MixtapePageFrame.tsx` | Song, fallback and `/app/m/:slug` | Shared detail header and home link |
| `MixtapeIcons.tsx` | Global | Logo, icons, brand marks |
| `CassettePlayer.tsx` | Mix pages | Retro cassette visualizer + playback |
| `RecordPlayer.tsx` | Mix pages | Vinyl record visualizer + playback |
| `SongPlayerShell.tsx` | Song pages | Audio player shell, progress, controls |
| `TrackPreview.tsx` | Editor, search | Track card, preview, add to mix |
| `MusicBrainzLookup.tsx` | Editor | Search MusicBrainz for canonical metadata |
| `PlaylistAssistant.tsx` | Editor | AI suggestions for track ordering |
| `ImportMixPanel.tsx` | Editor | Import from Spotify/Apple/YouTube |
| `DesignDialog.tsx` | Editor | Customize mix artwork, vibe, tags |
| `PostComposer.tsx` | Social | Compose Lens/Orb posts for mix |
| `LensFeed.tsx` | Social | Display Lens posts on mix/station |
| `LensAccountPicker.tsx` | Auth | Select Lens profile for publishing |
| `SignInButton.tsx` | Global | Privy auth (email, Google, passkey, wallet) |
| `FundUsdcButton.tsx` | Wallet | USDC onramp (Apple Pay, Coinbase, card) |
| `TipMeTokenModal.tsx` | Social | Tip creator with MeToken |
| `StationPlayer.tsx` | Station pages | Live stream player, schedule |
| `StationSupportButton.tsx` | Station pages | Support station (USDC/MeToken) |
| `StreamingAppLinks.tsx` | Song pages | Links to Spotify, Apple, YouTube, SoundCloud |
| `VoiceRecorder.tsx` | Dashboard | Record DJ narration |
| `SegmentComposer.tsx` | Station | Compose station segments |
| `LivepeerSongBridge.tsx` | Video | Livepeer integration for video clips |

---

## 🎣 HOOKS (app/hooks/)

| Hook | Purpose |
|------|---------|
| `useMixPlayback.ts` | Mix-level playback state, track queue, progress |
| `useSongPlayback.tsx` | Individual track playback, seeking, volume |
| `useLensPublishing.ts` | Publish to Lens, handle signatures, TX status |

---

## 🔌 API ROUTES (app/api/)

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/app/api/mixes` | GET/POST | List/create mixtapes |
| `/app/api/mixes/:id` | GET/PATCH/DELETE | CRUD single mix |
| `/app/api/mixes/:id/reorder` | POST | Reorder tracks `{ positions: [...] }` |
| `/app/api/mixes/:id/songs/:position` | DELETE | Remove track from mix |
| `/app/api/mixes/:id/dj-hosted` | GET/POST | DJ narration manifest |
| `/app/api/mixes/:id/dj-hosted/clip/:name` | GET | DJ narration audio clip |
| `/app/api/mixes/:id/dj-hosted/file` | GET | Compiled broadcast file (stream/download) |
| `/app/api/musicbrainz/recordings` | GET | MusicBrainz recording search proxy |
| `/app/api/songs` | GET/POST | Song library search |
| `/app/api/search` | GET | Combined search (mixes + songs) |
| `/app/api/timeline` | GET/POST | Timeline moments (news, drops, events) |
| `/app/api/agent/suggestions` | POST | AI curation/broadcast hints |
| `/app/api/stations/:id/segments/import-mix` | POST | Import mix into station programming |
| `/app/api/auth/session` | POST/DELETE | Privy session |
| `/app/api/marketing` | GET | Landing page data (rewritten from `/`) |

---

## 🎨 DESIGN TOKENS (targets for product UI)

| Token | Value | Usage |
|-------|-------|-------|
| **Primary Green** | `#00F5A0` | CTAs, accents, active states |
| **Deep Black** | `#0A0A0A` | Background |
| **Elevated Black** | `#1A1A1A` | Cards, surfaces |
| **Text Primary** | `#FFFFFF` | Headings, body |
| **Text Muted** | `#888888` | Secondary text |
| **Creative Orange** | `#FF6B35` | Warnings, highlights |
| **Font: Headlines** | Space Grotesk | Titles, logos |
| **Font: Body** | IBM Plex Sans | UI text |
| **Font: Mono** | IBM Plex Mono | Code, addresses |
| **Border Radius** | 8px (default) | Cards, buttons, inputs |
| **Spacing Base** | 4px | 4, 8, 16, 24, 32, 48, 64 |

---

## Local verification

The production build, standalone type check and 66 existing tests passed. Chromium captured 11 views at 375, 768 and 1440 pixels without document overflow. The capture set includes the marketing handler, Home, manual editor, edit gate, published and unavailable mix, station, song, dashboard, voice gate and admin form. A separate seeded local database supplied the published mix. Moving the first of three tracks to the end and back up one row passed in an unsaved draft.

The marketing handler check does not cover the deployed root rewrite. Authenticated sessions, persistence after publishing, external playback, live broadcasting, payments and social posting remain release checks. Capture names in this local run use numeric widths.

## 📱 SCREEN STATES TO DOCUMENT

### Per Screen, Capture:
1. **Desktop** (1440px)
2. **Tablet** (768px)
3. **Mobile** (375px)
4. **Empty State** (no data)
5. **Loading State** (skeletons)
6. **Error State** (toast, inline)
7. **Authenticated** vs **Unauthenticated**

### Priority Screens for Screenshot Update:
| Priority | Screen | Why |
|----------|--------|-----|
| **P0** | `/` Landing | New logo, hero, CTA |
| **P0** | `/app` Home | Main nav, search, mix cards |
| **P0** | `/app/edit` Editor | Core workflow, MusicBrainz, drag-drop |
| **P0** | `/app/m/:slug` Public Share | Viral loop, OG image, embed |
| **P1** | `/app/dashboard` | Creator tools, analytics, stations |
| **P1** | `/app/s/:handle` Station | Live player, schedule, follow |
| **P1** | `/app/songs/:id` | Track preview, streaming links |
| **P2** | `/app/dashboard/admin/songs` | Admin tools |
| **P2** | `/app/dashboard/voice` | DJ persona, agent config |

---

## 🔄 USER FLOWS TO VALIDATE

| Flow | Start | End | Critical Path |
|------|-------|-----|---------------|
| **Onboarding** | `/` → Sign in → `/app` | First mix created | Privy login → server session → Mix creation |
| **Create Mix** | `/app` → PLAYLIST → manual form | Published at `/app/m/:slug` | Search → Add → Reorder → Design → Publish |
| **Public Share** | `/app/m/:slug` (unauth) | Play / Browse | OG image → Cassette/Record player → CTA |
| **Station Host** | `/app/dashboard` | Live on `/app/s/:handle` | Create → Schedule → Go Live → Listeners |
| **DJ Narration** | `/app/dashboard/voice` | Broadcast on mix | Record → Generate → Compile → Publish |
| **Social Publish** | Mix page → Share | Lens/Orb post | Compose → Sign → Post → Timeline moment |

---

## 🧪 TEST CHECKLIST (Post-Deploy)

- [ ] Logo renders on landing, app shell, auth modal, public share
- [ ] Privy auth: email, Google, passkey, wallet all work
- [ ] Privy session persists across refresh
- [ ] Mix CRUD: create, edit, reorder, delete, publish
- [ ] MusicBrainz search returns canonical metadata
- [ ] Cassette + Record players animate + play audio
- [ ] Public share OG metadata correct (title, image, description)
- [ ] Station go-live → listeners see stream
- [ ] DJ narration generates + plays on mix
- [ ] Both X and Lens labels remain readable before and after selection. A mint border identifies the selection.
- [ ] Lens/Orb posting works (auth → compose → post)
- [ ] Home search finds mixes + songs
- [ ] Timeline moments appear on mix/station
- [ ] USDC fund button → Apple Pay / Coinbase / card
- [ ] MeToken tip modal works
- [ ] Responsive: mobile nav, tablet layout, desktop navigation
- [ ] Dark mode only (no light mode)
- [ ] No console errors, no hydration mismatches

---

## 📸 SCREENSHOT NAMING CONVENTION

```
screens/
├── landing/
│   ├── landing-desktop.png
│   ├── landing-tablet.png
│   ├── landing-mobile.png
│   └── landing-auth-modal.png
├── app-home/
│   ├── home-desktop.png
│   ├── home-tablet.png
│   ├── home-mobile.png
│   └── home-empty-state.png
├── editor/
│   ├── editor-desktop.png
│   ├── editor-track-search.png
│   ├── editor-design-dialog.png
│   └── editor-mobile.png
├── public-mix/
│   ├── mix-desktop.png
│   ├── mix-cassette-player.png
│   ├── mix-record-player.png
│   ├── mix-og-image.png
│   └── mix-mobile.png
├── dashboard/
│   ├── dashboard-desktop.png
│   ├── dashboard-stations.png
│   ├── dashboard-voice.png
│   └── dashboard-analytics.png
├── station/
│   ├── station-desktop.png
│   ├── station-live.png
│   └── station-mobile.png
└── song-detail/
    ├── song-desktop.png
    └── song-mobile.png
```

---

## 🚀 DEPLOYMENT CHECKLIST

- [ ] `prod` branch builds on Vercel
- [ ] `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` set
- [ ] `PINATA_JWT` set (for Pinata uploads)
- [ ] `MIXTAPE_CRTV_API_KEY` + `MIXTAPE_CRTV_API_URL` set
- [ ] `NEXT_PUBLIC_PRIVY_APP_ID` set
- [ ] CSP allows `api.g.alchemy.com`, `*.g.alchemy.com`, `auth.turnkey.com`
- [ ] `MIXTAPE_CSP_CONNECT_HOSTS` configured
- [ ] `MIXTAPE_EMBED_IFRAME_HOSTS` configured
- [ ] DJ narration script (`venice_dj_poc.py`) accessible
- [ ] Use one transparent `public/mixtape/mark.svg` per placement, 56×28 in headers. The SVG combines the two inward-facing wings from the Canva design. Render the full icon once without rotation.

---

## 📝 NOTES FOR DEVS

1. **DJ narration** — Python script in `workspace/scripts/venice_dj_poc.py` generates `dj-script.json` + clips
2. **MusicBrainz** — Proxy route at `/app/api/musicbrainz/recordings` avoids CORS
3. **Station import** — `/app/api/stations/:id/segments/import-mix` bulk imports mix tracks
4. **Agent suggestions** — `POST /app/api/agent/suggestions` returns curation hints for Pinata agent

---

## 🔗 REFERENCE LINKS

| Link | Purpose |
|------|---------|
| `https://mixtape.creativeplatform.xyz` | Production app |
| `https://mixtape.creativeplatform.xyz/app` | Product home |
| `https://github.com/sirgawain0x/pinata-mixtape` | Repo (prod branch) |
| `https://github.com/sirgawain0x/pinata-mixtape/tree/prod/workspace` | Agent context docs |
| `https://mixtape.creativeplatform.xyz/app/m/neon-rooftop-warm-up` | Example public mix |
| `https://mixtape.creativeplatform.xyz/app/s/chones` | Example station |

---

**Update this spec with screenshots after each deploy.** 📸🫡

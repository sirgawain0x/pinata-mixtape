# Unified Creative Platform Privy & Lens Setup

Mixtape (`mixtape.creativeplatform.xyz`), Creative TV (`tv.creativeplatform.xyz`), and Creative AI share one Privy App and one Lens App/Feed so users only sign in once across `*.creativeplatform.xyz`.

## 1. Shared Identifiers

| Resource | Value |
|---|---|
| Privy App ID | `cmqrf5xxj00120blbiim2zbwz` |
| Privy Custom Auth Domain | `privy.creativeplatform.xyz` |
| Lens App (`Creative Platform`) | `0x3412C2509EeF4f9A133E6D3638B9B3c06fc30111` |
| Lens Public Feed | `0x3c336f772167d789d8f781a7002c33451120D74D` |
| Lens Graph | `0x2B36706E8E352a273c34D108A5854A55cb2302A6` |
| Lens Namespace | `0x1E643F889D6eD970bADBD231C34F2C7C7105987A` |

## 2. Privy Dashboard Checklist

1. Open Privy App `cmqrf5xxj00120blbiim2zbwz` in https://dashboard.privy.io/.
2. **Create a dedicated App Client** for Mixtape (and one for Creative AI if separate) under *App settings → Clients*. Copy its `client-...` value into Mixtape's `NEXT_PUBLIC_PRIVY_CLIENT_ID`.
3. **Allowed origins**: add:
   - `https://tv.creativeplatform.xyz`
   - `https://mixtape.creativeplatform.xyz`
   - `http://localhost:3000` (dev)
   - `http://localhost:3001` (dev)
4. **Custom Auth Domain & Cross-Subdomain Cookies**:
   - Configure `privy.creativeplatform.xyz` (CNAME to the target Privy gives you in DNS for `creativeplatform.xyz`).
   - Enable cross-subdomain session cookies scoped to `creativeplatform.xyz` so signing in on `tv.creativeplatform.xyz` carries directly into `mixtape.creativeplatform.xyz`.
5. **Login Methods**: ensure `email`, `google`, `passkey`, `wallet`, and `farcaster` (plus `twitch` if used on Creative TV) are enabled.

## 3. Vercel Environment Variables (`pinata-mixtape`)

Update these in Vercel → `pinata-mixtape` → Settings → Environment Variables (Production & Preview), then redeploy:

- `NEXT_PUBLIC_PRIVY_APP_ID=cmqrf5xxj00120blbiim2zbwz`
- `NEXT_PUBLIC_PRIVY_CLIENT_ID=<mixtape-client-id-from-shared-app>`
- `NEXT_PUBLIC_PRIVY_AUTH_DOMAIN=https://privy.creativeplatform.xyz`
- `PRIVY_APP_SECRET=<shared-app-secret>`
- `NEXT_PUBLIC_LENS_APP_ADDRESS=0x3412C2509EeF4f9A133E6D3638B9B3c06fc30111`
- `NEXT_PUBLIC_LENS_FEED_ADDRESS=0x3c336f772167d789d8f781a7002c33451120D74D`
- `YOUTUBE_API_KEY=<server-only-youtube-data-api-v3-key>`
- `HERMES_SWARM_URL=https://hermes-swarm-3ortoh2aiq-ue.a.run.app`
- `HERMES_API_KEY=<hermes-api-server-key>`

## 4. Database Cleanup & Creator Wallet Remap

### Remove the 6 empty (0-song) mixes in production
```bash
# Dry run via remote API
npx tsx scripts/prune-empty-mixes.ts --remote-url https://mixtape.creativeplatform.xyz

# Apply via remote API
MIXTAPE_WRITE_TOKEN=... npx tsx scripts/prune-empty-mixes.ts --remote-url https://mixtape.creativeplatform.xyz --apply

# Or directly against Turso
TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... npx tsx scripts/prune-empty-mixes.ts --apply
```

### Remap an existing Mixtape embedded wallet after flipping Privy App ID
```bash
# Dry run
TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... npx tsx scripts/remap-creator-wallet.ts --from 0xOldWallet --to 0xNewCreativeTvWallet

# Apply
TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... npx tsx scripts/remap-creator-wallet.ts --from 0xOldWallet --to 0xNewCreativeTvWallet --apply
```

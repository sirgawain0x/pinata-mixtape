# Playlist AI access

Chat, editor fill and regeneration share three lifetime requests per signed-in creator.
A successful reply counts even when it asks for clarification. Provider fallback
counts once. Handled failures release the reservation. A server crash after
reservation can consume a use. The separate paid x402 pilot is unchanged.

After schema bootstrap, use this parameterized query from a trusted admin tool
to grant or revoke access. Bind the creator ID and 1 for active or 0 for inactive.
Only set the flag after verifying membership. There is no billing sync yet.

```sql
INSERT INTO playlist_ai_usage (creator_id, member) VALUES (?, ?)
ON CONFLICT(creator_id) DO UPDATE SET member = excluded.member;
```

Membership suspends counting. The previous balance resumes on cancellation.
Per-minute rate limits still apply. Manual editing never consumes a request.

## CRTVAI checkout

Checkout stays hidden unless NEXT_PUBLIC_CHAIN_ID is 8453 and the server has a
valid MIXTAPE_CRTVAI_TREASURY. Use a dedicated Base receiver that no other
product accepts as payment. Configure a Base mainnet RPC, the matching wallet
policy and a persistent database. Rebuild after changing public settings.
Do not change the Sepolia x402 pilot to use mainnet funds.

After the three free replies, one successful AI response costs the CRTVAI
mint quote for 0.05 USDC, including follow-ups. The user explicitly buys one
request before sending. A separate 1 USDC top-up mints tokens to the user's
smart wallet. Mint output varies with the curve. No automatic purchases.
The mint quote is not a guarantee of treasury redemption value.

An order lasts 75 seconds with a further 825 seconds for inclusion on Base.
The server checks three confirmations and records transaction hash plus log
index once. Failed generation releases the credit. Abandoned reservations
expire after two minutes. For delayed confirmation, reopen checkout in the
same browser and check the pending transaction. If browser storage is lost,
reconcile the order ID and Base transaction hash against the signed-in
creator before retrying verification. Late transfers need manual review.

Before production, test a real smart-wallet purchase, reload during confirmation,
and verify the treasury receipt and a failed generation retry. No live payment
is required to run npm run test:mixtape.

## Optional Pixels linking

Keep the existing Pixels Privy account, projects and wallet as the default.
For a future opt-in pilot, enable Creative Platform as a Privy global wallet
provider and Pixels as an allowed consumer. Verify the provider app ID and
linked signer server-side. Compare the actual Base smart-account address from
Mixtape with the linked Pixels account before showing a shared balance.
Require explicit wallet selection and fresh app-specific permissions. Test
unlinking and recovery without moving assets or changing project ownership.

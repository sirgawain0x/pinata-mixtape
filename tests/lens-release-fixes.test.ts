import assert from "node:assert/strict";
import { test } from "node:test";
import { completeLensReactionResult, isLensTransactionRequest } from "../lib/lens-mutation-result";
import { assertFreeLensOperation } from "../lib/lens-operation";
import {
  LENS_POST_MAX_CHARACTERS,
  lensPostBodyTooLarge,
  validateLensPostContent,
} from "../lib/lens-post-content";
import { requireSignedInForLensAccountLookup } from "../lib/lens-account-access";
import { switchWalletToLensChain } from "../lib/lens-wallet";
import { CREATIVE_PLATFORM_LENS_DEFAULTS, MIXTAPE_LENS } from "../lib/lens-config";

test("post content uses one Lens-safe character limit", () => {
  assert.equal(LENS_POST_MAX_CHARACTERS, 2000);
  assert.deepEqual(validateLensPostContent("a".repeat(2000)), { ok: true, content: "a".repeat(2000) });
  const over = validateLensPostContent("a".repeat(2001));
  assert.equal(over.ok, false);
  if (!over.ok) assert.equal(over.status, 400);
});

test("oversized HTTP bodies are rejected before JSON parse", () => {
  assert.equal(lensPostBodyTooLarge(12_001, 10), true);
  assert.equal(lensPostBodyTooLarge(null, 12_001), true);
  assert.equal(lensPostBodyTooLarge(100, 100), false);
});

test("reaction operations reject paid Lens transactions before signing", () => {
  const paid = { __typename: "SelfFundedTransactionRequest" as const };
  assert.ok(isLensTransactionRequest(paid));
  assert.throws(() => assertFreeLensOperation(paid), /no payment was submitted/);
});

test("AddReactionResponse is not submitted to the wallet adapter", () => {
  assert.equal(isLensTransactionRequest({ __typename: "AddReactionResponse", success: true }), false);
  assert.doesNotThrow(() => completeLensReactionResult({ __typename: "UndoReactionResponse", success: true }));
});

test("lens account GET requires a Mixtape session", () => {
  assert.deepEqual(requireSignedInForLensAccountLookup(false), {
    status: 401,
    message: "Sign in to view Lens account links.",
  });
  assert.equal(requireSignedInForLensAccountLookup(true), null);
});

test("switchChain rejection surfaces a clear Lens network message", async () => {
  await assert.rejects(
    () =>
      switchWalletToLensChain(
        {
          switchChain: async () => {
            throw new Error("User rejected the request.");
          },
        },
        232
      ),
    /Could not switch your wallet to Lens: User rejected the request\./
  );
});

test("MIXTAPE_LENS consolidates onto Creative Platform App and public feed", () => {
  assert.equal(CREATIVE_PLATFORM_LENS_DEFAULTS.app, "0x3412C2509EeF4f9A133E6D3638B9B3c06fc30111");
  assert.equal(CREATIVE_PLATFORM_LENS_DEFAULTS.feed, "0x3c336f772167d789d8f781a7002c33451120D74D");
  assert.equal(MIXTAPE_LENS.app, "0x3412C2509EeF4f9A133E6D3638B9B3c06fc30111");
  assert.equal(MIXTAPE_LENS.feed, "0x3c336f772167d789d8f781a7002c33451120D74D");
  assert.equal(MIXTAPE_LENS.graph, "0x2B36706E8E352a273c34D108A5854A55cb2302A6");
  assert.equal(MIXTAPE_LENS.sponsorship, null);
});

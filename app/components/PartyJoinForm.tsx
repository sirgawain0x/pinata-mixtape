"use client";

import { useRouter } from "next/navigation";
import { FormEvent, useState } from "react";
import { normalizePartyCode } from "../../lib/party-code";

export default function PartyJoinForm() {
  const router = useRouter();
  const [codeInput, setCodeInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const normalized = normalizePartyCode(codeInput);
    if (!normalized) {
      setError("Enter the 6-character code shown on the TV screen.");
      return;
    }

    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/app/api/party/${encodeURIComponent(normalized)}/claim`, {
        method: "POST"
      });
      const data = (await res.json().catch(() => ({}))) as {
        remoteToken?: string;
        error?: string;
      };
      if (!res.ok || !data.remoteToken) {
        setError(data.error || "Could not connect to that TV code.");
        return;
      }
      try {
        sessionStorage.setItem(`mixtape_party_token:${normalized}`, data.remoteToken);
      } catch {
        // Ignore storage errors.
      }
      router.push(`/party/${normalized}`);
    } catch {
      setError("Network error while connecting to the TV.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="party-join-form" onSubmit={onSubmit}>
      <label className="party-join-label" htmlFor="party-code-input">
        TV pairing code
      </label>
      <input
        aria-describedby={error ? "party-join-error" : undefined}
        autoCapitalize="characters"
        autoComplete="off"
        autoFocus
        id="party-code-input"
        inputMode="text"
        maxLength={7}
        onChange={(event) => {
          setCodeInput(event.target.value.toUpperCase());
          if (error) setError("");
        }}
        placeholder="ABC-DEF"
        value={codeInput}
      />
      {error ? (
        <p className="mt-error" id="party-join-error" role="alert">
          {error}
        </p>
      ) : null}
      <button className="mt-primary party-remote-connect-btn" disabled={busy} type="submit">
        {busy ? "Connecting…" : "Connect to TV"}
      </button>
    </form>
  );
}

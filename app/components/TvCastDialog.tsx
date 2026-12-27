"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useState } from "react";
import type { CastOutputControls } from "../hooks/useCastOutput";
import { normalizePartyCode } from "../../lib/party-code";
import DesignDialog from "./DesignDialog";

type TvCastDialogProps = {
  mixTitle: string;
  tvHref: string;
  tvAbsoluteUrl: string;
  castOutput: CastOutputControls;
  onClose: () => void;
};

export default function TvCastDialog({
  mixTitle,
  tvHref,
  tvAbsoluteUrl,
  castOutput,
  onClose
}: TvCastDialogProps) {
  const router = useRouter();
  const [codeInput, setCodeInput] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [copyStatus, setCopyStatus] = useState("");

  async function copyTvLink() {
    try {
      await navigator.clipboard.writeText(tvAbsoluteUrl);
      setCopyStatus("TV link copied.");
    } catch {
      setCopyStatus("Copy the TV link from your address bar.");
    }
  }

  async function handleConnect(event: FormEvent) {
    event.preventDefault();
    const normalized = normalizePartyCode(codeInput);
    if (!normalized) {
      setConnectError("Enter a valid 6-character code shown on the TV (letters & numbers).");
      return;
    }

    setConnecting(true);
    setConnectError("");
    try {
      const response = await fetch(`/app/api/party/${encodeURIComponent(normalized)}/claim`, {
        method: "POST"
      });
      const data = (await response.json().catch(() => ({}))) as {
        remoteToken?: string;
        error?: string;
      };
      if (!response.ok || !data.remoteToken) {
        setConnectError(data.error || "Could not connect to that TV code.");
        return;
      }
      try {
        sessionStorage.setItem(`mixtape_party_token:${normalized}`, data.remoteToken);
      } catch {
        // Ignore storage errors (private browsing restrictions).
      }
      onClose();
      router.push(`/party/${normalized}`);
    } catch {
      setConnectError("Network error while connecting to the TV. Try again.");
    } finally {
      setConnecting(false);
    }
  }

  return (
    <DesignDialog className="cast-dialog" onClose={onClose} title="Cast & TV Mode">
      <div className="cast-dialog-body">
        <section className="cast-dialog-section">
          <p className="mt-kicker">BIG SCREEN</p>
          <h3>TV / Party Mode</h3>
          <p className="cast-dialog-copy">
            Open <strong>{mixTitle}</strong> in a fullscreen TV layout with Up Next queue, live notes,
            and a QR code guests can scan. No login required for public mixes.
          </p>
          <div className="cast-dialog-actions">
            <Link className="mt-primary" href={tvHref} onClick={onClose}>
              Open TV / Party Mode ↗
            </Link>
            <button className="cast-dialog-secondary" onClick={() => void copyTvLink()} type="button">
              Copy TV link
            </button>
          </div>
          {copyStatus ? (
            <p className="mt-note" role="status">
              {copyStatus}
            </p>
          ) : null}
        </section>

        <section className="cast-dialog-section">
          <p className="mt-kicker">PHONE REMOTE</p>
          <h3>Control a TV from this device</h3>
          <p className="cast-dialog-copy">
            Already have TV / Party Mode open on a laptop or TV? Enter the 6-character code shown
            when pairing is open on the TV.
          </p>
          <form className="cast-dialog-form" onSubmit={handleConnect}>
            <input
              aria-label="6-character TV pairing code"
              autoCapitalize="characters"
              autoComplete="off"
              inputMode="text"
              maxLength={7}
              onChange={(event) => {
                setCodeInput(event.target.value.toUpperCase());
                if (connectError) setConnectError("");
              }}
              placeholder="ABC-DEF"
              value={codeInput}
            />
            <button className="mt-primary" disabled={connecting} type="submit">
              {connecting ? "Connecting…" : "Connect to TV"}
            </button>
          </form>
          {connectError ? (
            <p className="mt-error" role="alert">
              {connectError}
            </p>
          ) : null}
        </section>

        <section className="cast-dialog-section">
          <p className="mt-kicker">AIRPLAY & CHROMECAST</p>
          <h3>Direct device output</h3>
          {castOutput.canCastDirectMedia ? (
            <>
              <p className="cast-dialog-copy">
                Send the currently loaded hosted audio or Livepeer video directly to an AirPlay or
                Chromecast receiver.
              </p>
              <div className="cast-dialog-actions">
                <button
                  className="mt-primary"
                  onClick={() => void castOutput.promptCast()}
                  type="button"
                >
                  {castOutput.castLabel}
                </button>
              </div>
              {castOutput.statusMessage ? (
                <p className="mt-note" role="status">
                  {castOutput.statusMessage}
                </p>
              ) : null}
            </>
          ) : (
            <p className="cast-dialog-copy">
              Direct AirPlay and Chromecast output works on hosted audio and Livepeer video tracks.
              For YouTube-backed tracks, open <strong>TV / Party Mode</strong> on a laptop or TV
              browser, use Chrome <em>Cast tab</em>, or mirror your phone screen via iOS Screen
              Mirroring / Android Cast.
            </p>
          )}
        </section>
      </div>
    </DesignDialog>
  );
}

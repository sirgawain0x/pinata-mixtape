import Link from "next/link";
import type { Metadata } from "next";
import { MixtapeMark } from "../components/MixtapeIcons";
import PartyJoinForm from "../components/PartyJoinForm";

export const metadata: Metadata = {
  title: "Connect to TV Remote",
  description: "Enter a 6-character TV pairing code to control Creative Mixtape playback from your phone."
};

export default function PartyIndexPage() {
  return (
    <main id="mixtape-ui" className="mixtape-ui party-remote-shell">
      <div className="party-remote-card">
        <header className="party-remote-header">
          <Link className="mt-brand" href="/">
            <MixtapeMark small />
            <span>MIXTAPE</span>
          </Link>
        </header>
        <p className="mt-kicker">PHONE REMOTE</p>
        <h1>Connect to a TV</h1>
        <p className="party-remote-muted">
          Open <strong>TV / Party Mode</strong> on a laptop or TV, tap{" "}
          <strong>Pair Phone Remote</strong>, and enter the 6-character code here.
        </p>
        <PartyJoinForm />
        <Link className="party-remote-back-link" href="/">
          ← Back to Mixtape
        </Link>
      </div>
    </main>
  );
}

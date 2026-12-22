import Link from "next/link";
import MixtapePageFrame from "./components/MixtapePageFrame";

export default function NotFound() {
  return (
    <MixtapePageFrame>
      <section className="mt-empty">
        <h1>Page unavailable</h1>
        <p>The link may be out of date or private.</p>
        <Link className="mt-primary" href="/">Browse Mixtape</Link>
      </section>
    </MixtapePageFrame>
  );
}

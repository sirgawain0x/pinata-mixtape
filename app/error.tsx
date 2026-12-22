"use client";

import MixtapePageFrame from "./components/MixtapePageFrame";

export default function ErrorPage({ retry }: { retry: () => void }) {
  return (
    <MixtapePageFrame>
      <section className="mt-empty" role="alert">
        <h1>We couldn’t load this page</h1>
        <p>Try again or use the Mixtape logo to return home.</p>
        <button type="button" onClick={retry}>Try again</button>
      </section>
    </MixtapePageFrame>
  );
}

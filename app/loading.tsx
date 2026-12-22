import MixtapePageFrame from "./components/MixtapePageFrame";

export default function Loading() {
  return (
    <MixtapePageFrame>
      <section role="status" className="mt-empty">
        Loading Mixtape…
        <div className="mt-skeleton" aria-hidden="true" />
      </section>
    </MixtapePageFrame>
  );
}

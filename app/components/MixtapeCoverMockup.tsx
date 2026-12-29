"use client";

export type MixtapeCoverMockupProps = {
  title: string;
  imageUrl?: string | null;
  loading?: boolean;
  loadingLabel?: string;
};

export default function MixtapeCoverMockup({
  title,
  imageUrl,
  loading = false,
  loadingLabel = "Generating cover…"
}: MixtapeCoverMockupProps) {
  const spineTitle = (title.trim() || "My Mixtape").slice(0, 48);

  return (
    <div className="mt-cover-mockup" aria-label={`Mixtape cover preview for ${spineTitle}`}>
      <div className="mt-cover-mockup-spine" aria-hidden="true">
        <span>{spineTitle}</span>
      </div>
      <div className="mt-cover-mockup-art">
        {imageUrl ? (
          <img
            src={imageUrl}
            alt={`Album cover preview for ${spineTitle}`}
            className="mt-cover-mockup-img"
          />
        ) : (
          <div className="mt-cover-mockup-placeholder">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
              />
            </svg>
            <strong>Generate your cover</strong>
            <small>Describe the artwork and preview it here.</small>
          </div>
        )}
        {loading ? (
          <div className="mt-cover-mockup-loading" role="status" aria-live="polite">
            <span className="mt-cover-spinner" aria-hidden="true" />
            <span>{loadingLabel}</span>
          </div>
        ) : null}
        <div className="mt-cover-mockup-glare" aria-hidden="true" />
      </div>
    </div>
  );
}

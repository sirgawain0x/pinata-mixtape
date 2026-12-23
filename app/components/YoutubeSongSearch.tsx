"use client";

import { useCallback, useEffect, useState } from "react";
import { youtubeEmbedUrl, youtubeVideoId } from "../../lib/youtube";

export type YoutubeSongMatch = {
  videoId: string;
  watchUrl: string;
  embedUrl: string;
  title: string;
  rawTitle?: string;
  artist: string;
  channelTitle?: string;
  thumbnailUrl?: string;
  duration?: string;
  durationSeconds?: number | null;
};

type Props = {
  onAdd: (match: YoutubeSongMatch) => void;
  onSelectForEdit: (match: YoutubeSongMatch) => void;
};

const APP_BASE = "/app";

export default function YoutubeSongSearch({ onAdd, onSelectForEdit }: Props) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<YoutubeSongMatch[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unconfigured, setUnconfigured] = useState(false);

  const directVideoId = youtubeVideoId(query.trim());

  const runSearch = useCallback(async (searchQuery: string, signal?: AbortSignal) => {
    const trimmed = searchQuery.trim();
    if (trimmed.length < 2 || youtubeVideoId(trimmed)) {
      setResults([]);
      setError("");
      return;
    }
    setBusy(true);
    setError("");
    setUnconfigured(false);
    try {
      const params = new URLSearchParams({ q: trimmed, limit: "6" });
      const response = await fetch(`${APP_BASE}/api/youtube/search?${params}`, { signal });
      const data = (await response.json().catch(() => ({}))) as {
        results?: YoutubeSongMatch[];
        configured?: boolean;
        error?: string;
      };
      if (data.configured === false) {
        setUnconfigured(true);
        setResults([]);
        setError(data.error ?? "YouTube search is unavailable right now. Paste a YouTube link directly.");
        return;
      }
      if (!response.ok) {
        throw new Error(data.error ?? "YouTube search failed.");
      }
      setResults(data.results ?? []);
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setError((err as Error).message);
      setResults([]);
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2 || youtubeVideoId(trimmed)) {
      setResults([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void runSearch(trimmed, controller.signal);
    }, 400);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, runSearch]);

  function useDirectUrl() {
    if (!directVideoId) return;
    const watchUrl = `https://www.youtube.com/watch?v=${directVideoId}`;
    const match: YoutubeSongMatch = {
      videoId: directVideoId,
      watchUrl,
      embedUrl: youtubeEmbedUrl(watchUrl),
      title: "",
      artist: "",
      thumbnailUrl: `https://i.ytimg.com/vi/${directVideoId}/mqdefault.jpg`,
      duration: "",
      durationSeconds: null,
    };
    onSelectForEdit(match);
    setQuery("");
  }

  return (
    <section className="editor-mb-section" aria-label="Search YouTube songs">
      <p className="eyebrow">Find songs on YouTube</p>
      <p className="muted editor-mb-hint">
        Search by song, artist, or paste any YouTube / YouTube Music URL for instant playback.
      </p>
      <div className="mt-yt-search-row">
        <input
          type="text"
          aria-label="Search YouTube for a song or paste a YouTube URL"
          placeholder="Artist, song title, or https://youtube.com/watch?v=…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              if (directVideoId) useDirectUrl();
              else void runSearch(query);
            }
          }}
        />
        {directVideoId ? (
          <button type="button" onClick={useDirectUrl}>
            Use URL
          </button>
        ) : (
          <button
            type="button"
            disabled={busy || query.trim().length < 2}
            onClick={() => void runSearch(query)}
          >
            {busy ? "…" : "Search"}
          </button>
        )}
      </div>
      {busy ? <p className="muted" role="status">Searching YouTube…</p> : null}
      {error ? (
        <p className={unconfigured ? "mt-note" : "signin-error"} role={unconfigured ? "status" : "alert"}>
          {error}
        </p>
      ) : null}
      {results.length > 0 ? (
        <ul className="mb-results mt-yt-results">
          {results.map((item) => (
            <li key={item.videoId} className="mt-yt-result-row">
              {item.thumbnailUrl ? (
                <img
                  src={item.thumbnailUrl}
                  alt=""
                  width={64}
                  height={36}
                  className="mt-yt-thumb"
                  loading="lazy"
                />
              ) : null}
              <span className="mt-yt-meta">
                <strong>{item.title || item.rawTitle}</strong>
                <small>
                  {item.artist}
                  {item.duration ? ` · ${item.duration}` : ""}
                </small>
              </span>
              <span className="mt-yt-actions">
                <button
                  type="button"
                  onClick={() => {
                    onAdd(item);
                  }}
                >
                  Add
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    onSelectForEdit(item);
                    setResults([]);
                    setQuery("");
                  }}
                >
                  Edit
                </button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

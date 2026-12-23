"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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

  const debounceTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastSearchedQueryRef = useRef("");
  const inFlightQueryRef = useRef("");

  const directVideoId = youtubeVideoId(query.trim());

  const cancelPendingDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const runSearch = useCallback(
    async (searchQuery: string) => {
      cancelPendingDebounce();

      const trimmed = searchQuery.trim();
      if (trimmed.length < 2 || youtubeVideoId(trimmed)) {
        abortRef.current?.abort();
        inFlightQueryRef.current = "";
        lastSearchedQueryRef.current = "";
        setResults([]);
        setError("");
        setBusy(false);
        return;
      }

      if (trimmed === inFlightQueryRef.current || trimmed === lastSearchedQueryRef.current) {
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      inFlightQueryRef.current = trimmed;
      setBusy(true);
      setError("");
      setUnconfigured(false);
      try {
        const params = new URLSearchParams({ q: trimmed, limit: "6" });
        const response = await fetch(`${APP_BASE}/api/youtube/search?${params}`, {
          signal: controller.signal,
        });
        const data = (await response.json().catch(() => ({}))) as {
          results?: YoutubeSongMatch[];
          configured?: boolean;
          error?: string;
        };
        if (controller.signal.aborted) return;
        if (data.configured === false) {
          inFlightQueryRef.current = "";
          lastSearchedQueryRef.current = "";
          setUnconfigured(true);
          setResults([]);
          setError(data.error ?? "YouTube search is unavailable right now. Paste a YouTube link directly.");
          return;
        }
        if (!response.ok) {
          throw new Error(data.error ?? "YouTube search failed.");
        }
        inFlightQueryRef.current = "";
        lastSearchedQueryRef.current = trimmed;
        setResults(data.results ?? []);
      } catch (err) {
        if (controller.signal.aborted || (err as Error).name === "AbortError") {
          if (inFlightQueryRef.current === trimmed) inFlightQueryRef.current = "";
          return;
        }
        inFlightQueryRef.current = "";
        lastSearchedQueryRef.current = "";
        setError((err as Error).message);
        setResults([]);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    },
    [cancelPendingDebounce]
  );

  useEffect(() => {
    const trimmed = query.trim();
    cancelPendingDebounce();
    if (trimmed.length < 2 || youtubeVideoId(trimmed)) {
      abortRef.current?.abort();
      inFlightQueryRef.current = "";
      lastSearchedQueryRef.current = "";
      setResults([]);
      setBusy(false);
      return;
    }
    if (trimmed === inFlightQueryRef.current || trimmed === lastSearchedQueryRef.current) return;
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void runSearch(trimmed);
    }, 400);
    return () => {
      cancelPendingDebounce();
    };
  }, [cancelPendingDebounce, query, runSearch]);

  useEffect(() => {
    return () => {
      cancelPendingDebounce();
      abortRef.current?.abort();
    };
  }, [cancelPendingDebounce]);

  function useDirectUrl() {
    if (!directVideoId) return;
    cancelPendingDebounce();
    abortRef.current?.abort();
    inFlightQueryRef.current = "";
    lastSearchedQueryRef.current = "";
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
          <button type="button" className="mt-yt-search-submit" onClick={useDirectUrl}>
            Use URL
          </button>
        ) : (
          <button
            type="button"
            className="mt-yt-search-submit"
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
        <ul className="mt-yt-results">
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
                  className="mt-yt-add-button"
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

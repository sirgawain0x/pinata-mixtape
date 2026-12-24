"use client";

import { PlaylistCheckout } from "./PlaylistCheckout";
import { usePlaylistUsage } from "./usePlaylistUsage";

import Link from "next/link";
import { FormEvent, useEffect, useRef, useState } from "react";
import type { Mix, Track } from "../mixtape-app";
import type { MixInput } from "../../lib/mixtapes";
import { inferAssistantTrackEmbed } from "../../lib/song-playback";
import DesignDialog from "./DesignDialog";
import { MixtapeIcon, MixtapeMark } from "./MixtapeIcons";

type Message = { role: "user" | "assistant"; content: string };
type MatchedMix = { id: number; slug: string | null; title: string; genre?: string; trackCount: number };

const PENDING_DRAFT_KEY = "mixtape:pending-draft";

function editorDraft(input: MixInput): Partial<Mix> {
  return {
    ...input,
    tracks: (input.tracks ?? []).map((track): Track => {
      const embed = inferAssistantTrackEmbed(track.listenUrl, track.youtubeUrl);
      return {
        title: track.title,
        artist: track.artist,
        releaseYear: track.releaseYear ?? "",
        duration: track.duration ?? "",
        bpm: track.bpm ?? "",
        energy: track.energy ?? "",
        moodTags: track.moodTags ?? [],
        sceneTags: track.sceneTags ?? [],
        notes: track.notes ?? "",
        musicbrainzId: track.musicbrainzId ?? "",
        musicbrainzUrl: track.musicbrainzUrl ?? "",
        youtubeUrl: embed.youtubeUrl || track.youtubeUrl || "",
        listenUrl: track.listenUrl ?? "",
        creativeTvUrl: track.creativeTvUrl ?? "",
        embedSourceKind: track.embedSourceKind ?? embed.embedSourceKind,
        embedIframeUrl: track.embedIframeUrl ?? embed.embedIframeUrl,
        albumTitle: track.albumTitle,
        releaseDate: track.releaseDate,
      };
    }),
  };
}

export function savePendingAssistantDraft(draft: Partial<Mix>) {
  try {
    sessionStorage.setItem(PENDING_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // sessionStorage may be unavailable in restricted browsers
  }
}

export function consumePendingAssistantDraft(): Partial<Mix> | null {
  try {
    const raw = sessionStorage.getItem(PENDING_DRAFT_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(PENDING_DRAFT_KEY);
    const parsed = JSON.parse(raw) as Partial<Mix>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export default function PlaylistAssistant({
  signedIn,
  initialPrompt = "",
  onClose,
  onForm,
  onReview,
  onRequireSignIn,
}: {
  signedIn: boolean;
  initialPrompt?: string;
  onClose: () => void;
  onForm: () => void;
  onReview: (draft: Partial<Mix>) => void;
  onRequireSignIn?: (draft: Partial<Mix>) => void;
}) {
  const { exhausted, payer, setCredit, notice: usageNotice, updateUsage } = usePlaylistUsage();
  const [messages, setMessages] = useState<Message[]>([]);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [draft, setDraft] = useState<MixInput | null>(null);
  const [matchedMixes, setMatchedMixes] = useState<MatchedMix[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    if (messages.length) bottomRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [messages, busy]);

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!prompt.trim() || busy || exhausted) return;
    const next: Message[] = [...messages, { role: "user", content: prompt.trim() }];
    setMessages(next);
    setPrompt("");
    setBusy(true);
    setError("");
    const controller = new AbortController();
    abortRef.current = controller;
    const previousDraft = draft;
    try {
      const response = await fetch("/app/api/agent/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next.slice(-15), previousDraft }),
        signal: controller.signal,
      });
      updateUsage(response);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not reach Mixtape Agent.");
      setMessages([...next, { role: "assistant", content: data.reply }]);
      if (data.draft) setDraft(data.draft);
      if (Array.isArray(data.matchedMixes)) setMatchedMixes(data.matchedMixes);
    } catch (error) {
      if (!controller.signal.aborted) {
        setError((error as Error).message);
        setMessages(messages);
        setPrompt(next[next.length - 1].content);
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function handleReview() {
    if (!draft) return;
    const prepared = editorDraft(draft);
    if (!signedIn && onRequireSignIn) {
      savePendingAssistantDraft(prepared);
      onRequireSignIn(prepared);
      return;
    }
    onReview(prepared);
  }

  return (
    <DesignDialog title="Ask Mixtape Agent" onClose={onClose}>
      <div className="mt-assistant-intro">
        <MixtapeMark />
        <h3>WHAT’S YOUR SOUND?</h3>
        <p className="mt-note">
          Powered by <strong>Mixtape Agent</strong>. Search the catalog, discover YouTube tracks, or shape a new playlist together.
        </p>
      </div>
      <div className="mt-conversation" aria-live="polite" aria-busy={busy}>
        {messages.map((message, index) => (
          <p key={index} className={`mt-message ${message.role === "user" ? "mt-message-user" : ""}`}>
            <span className="mt-sr-only">{message.role === "user" ? "You" : "Mixtape Agent"}: </span>
            {message.content}
          </p>
        ))}
        {busy ? <p className="mt-note" role="status">Finding your sound…</p> : null}
      </div>
      {usageNotice && <p className="mt-note" role="status">{usageNotice}</p>}
      {exhausted && payer && <PlaylistCheckout key={payer} payer={payer} onCredit={setCredit} />}
      {!exhausted && <form className="mt-prompt-form" onSubmit={send}>
        <textarea
          aria-label="Message Mixtape Agent"
          placeholder="Find chill rooftop soul songs or build a sunset playlist…"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
          maxLength={4000}
          rows={2}
          disabled={busy}
        />
        <button aria-label="Send message" type="submit" disabled={busy || !prompt.trim()}>
          <MixtapeIcon name="arrow" />
        </button>
      </form>}
      {error ? <p role="alert" className="mt-error">{error}</p> : null}
      {matchedMixes.length > 0 ? (
        <section className="mt-draft-preview" aria-label="Matching Mixtape playlists">
          <p className="mt-kicker">IN THE CRATE</p>
          <ul>
            {matchedMixes.map((mix) => (
              <li key={mix.id}>
                <Link href={mix.slug ? `/m/${mix.slug}` : `/?mix=${mix.id}`} onClick={onClose}>
                  {mix.title} {mix.genre ? `· ${mix.genre}` : ""} ({mix.trackCount} tracks) ↗
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {draft ? (
        <section className="mt-draft-preview">
          <p className="mt-kicker">YOUR PLAYLIST DRAFT</p>
          <h3>{draft.title}</h3>
          <p className="mt-note">{[draft.genre, draft.creators?.join(" / ")].filter(Boolean).join(" · ")}</p>
          {draft.vibe || draft.useCase || draft.djPersona ? (
            <p className="mt-note">
              {[draft.vibe, draft.useCase, draft.djPersona].filter(Boolean).join(" · ")}
            </p>
          ) : null}
          <ol>
            {draft.tracks?.map((track, index) => (
              <li key={index}>
                {track.title} — {track.artist}
                {track.releaseYear ? ` (${track.releaseYear})` : ""}
                {track.youtubeUrl ? (
                  <>
                    {" "}
                    <a href={track.youtubeUrl} target="_blank" rel="noopener noreferrer">
                      YouTube ▶
                    </a>
                  </>
                ) : null}
              </li>
            ))}
          </ol>
          <p className="mt-note">
            {signedIn
              ? "Review the YouTube matches in the editor before saving."
              : "Sign in to save this draft to your library — we’ll keep it ready for you."}
          </p>
          <button className="mt-primary" onClick={handleReview} type="button">
            {signedIn ? "Review playlist →" : "Sign in to save →"}
          </button>
        </section>
      ) : null}
      <p className="mt-note">
        Mixtape Agent resolves playable YouTube tracks and syncs with Creative AI when you’re signed in.
      </p>
      <div className="mt-assistant-actions">
        <button type="button" onClick={onForm}>
          Use the form instead ↗
        </button>
        {messages.length ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setMessages([]);
              setDraft(null);
              setMatchedMixes([]);
              setError("");
            }}
          >
            Start over
          </button>
        ) : null}
      </div>
      <div ref={bottomRef} />
    </DesignDialog>
  );
}

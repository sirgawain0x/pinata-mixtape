"use client";

import { PlaylistCheckout } from "./PlaylistCheckout";
import { usePlaylistUsage } from "./usePlaylistUsage";

import { FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLogin, usePrivy } from "@privy-io/react-auth";
import type { EmbedSourceKind } from "../../lib/embed-sources";
import {
  buildCompactAiDraftPayload,
  mergeAiDraftIntoEditorState,
  mergeTracksForEditor,
  type EditableMetadataField,
  type EditorAiMode,
  type EditorFormSnapshot,
  type EditorFormTrack,
  type EditorTrackOrigin,
} from "../../lib/editor-ai-draft";
import { DJ_PERSONAS } from "../../lib/playlist-details";
import type { MixInput } from "../../lib/mixtapes";
import { buildYoutubeSearchUrl, isYoutubeSearchUrl } from "../../lib/recording-links";
import { inferAssistantTrackEmbed } from "../../lib/song-playback";
import { legacyStreamingEditorNote } from "../../lib/track-playback-policy";
import { youtubeVideoId } from "../../lib/youtube";
import type { Mix, Track } from "../mixtape-app";
import MusicBrainzLookup, { type MbRecording } from "./MusicBrainzLookup";
import YoutubeSongSearch, { type YoutubeSongMatch } from "./YoutubeSongSearch";
import TrackPreview from "./TrackPreview";
import DesignDialog from "./DesignDialog";
import MixtapeCoverStudio from "./MixtapeCoverStudio";

const APP_BASE = "/app";

type Props = {
  mix: Mix | null;
  onClose: () => void;
  onSaved: (mix: Mix) => void;
  initialDraft?: Partial<Mix>;
  defaultCreatorName?: string;
  canSave?: boolean;
};

function trackToDraft(track: Track, origin: EditorTrackOrigin = "manual"): EditorFormTrack {
  return {
    title: track.title,
    artist: track.artist,
    releaseYear: track.releaseYear,
    releaseDate: track.releaseDate ?? "",
    albumTitle: track.albumTitle ?? "",
    duration: track.duration,
    bpm: track.bpm,
    energy: track.energy,
    moodTags: track.moodTags,
    sceneTags: track.sceneTags,
    youtubeUrl: track.youtubeUrl,
    creativeTvUrl: track.creativeTvUrl ?? "",
    listenUrl: track.listenUrl,
    musicbrainzId: track.musicbrainzId ?? "",
    musicbrainzUrl: track.musicbrainzUrl,
    embedSourceKind: track.embedSourceKind ?? "youtube",
    embedIframeUrl: track.embedIframeUrl ?? "",
    notes: track.notes,
    origin,
  };
}

const emptyDraft = (): EditorFormTrack => ({
  title: "",
  artist: "",
  releaseYear: "",
  releaseDate: "",
  albumTitle: "",
  duration: "",
  bpm: "",
  energy: "",
  moodTags: [],
  sceneTags: [],
  youtubeUrl: "",
  creativeTvUrl: "",
  listenUrl: "",
  musicbrainzId: "",
  musicbrainzUrl: "",
  embedSourceKind: "youtube",
  embedIframeUrl: "",
  notes: "",
  origin: "manual",
});

function assistantTrackToDraft(track: NonNullable<MixInput["tracks"]>[number]): EditorFormTrack {
  const embed = inferAssistantTrackEmbed(track.listenUrl, track.youtubeUrl);
  return trackToDraft(
    {
      title: track.title,
      artist: track.artist,
      releaseYear: track.releaseYear ?? "",
      releaseDate: track.releaseDate ?? "",
      albumTitle: track.albumTitle ?? "",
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
    },
    "ai"
  );
}

function initialManualFieldsForMix(mix: Mix | null): Set<EditableMetadataField> {
  const set = new Set<EditableMetadataField>();
  if (!mix) return set;
  if (mix.title.trim()) set.add("title");
  if (mix.description.trim()) set.add("description");
  if (mix.genre.trim()) set.add("genre");
  if (mix.vibe.trim()) set.add("vibe");
  if (mix.useCase.trim()) set.add("useCase");
  if (mix.slug.trim()) set.add("slug");
  if (mix.creators.length > 0) set.add("creators");
  if (mix.djPersona.trim()) set.add("djPersona");
  return set;
}

async function readJson<T>(response: Response): Promise<T & { error?: string }> {
  return (await response.json().catch(() => ({}))) as T & { error?: string };
}

export default function MixtapeEditor({
  mix,
  onClose,
  onSaved,
  initialDraft,
  defaultCreatorName,
  canSave = true,
}: Props) {
  const source = mix ?? initialDraft;
  const { ready, authenticated } = usePrivy();
  const { login } = useLogin();
  const saving = useRef(false);
  const aiAbortRef = useRef<AbortController | null>(null);
  const manualFieldsRef = useRef<Set<EditableMetadataField>>(initialManualFieldsForMix(mix));
  const requestInFlightRef = useRef(false);
  const editedDuringRequestRef = useRef<Set<EditableMetadataField>>(new Set());

  const aiPromptId = useId();
  const djPersonaListId = useId();
  const slugHintId = useId();
  const sourceUrlHintId = useId();

  const [creators, setCreators] = useState(
    source?.creators?.length
      ? source.creators.join(", ")
      : !mix && defaultCreatorName?.trim()
        ? defaultCreatorName.trim()
        : ""
  );
  const [genre, setGenre] = useState(source?.genre ?? "");
  const [sourceUrl, setSourceUrl] = useState(source?.sourceUrl ?? "");
  const [title, setTitle] = useState(source?.title ?? "");
  const [description, setDescription] = useState(source?.description ?? "");
  const [vibe, setVibe] = useState(source?.vibe ?? "");
  const [useCase, setUseCase] = useState(source?.useCase ?? "");
  const [djPersona, setDjPersona] = useState(source?.djPersona || "Velvet Static");
  const [coverUrl, setCoverUrl] = useState(source?.coverUrl ?? "");
  const [isPublic, setIsPublic] = useState(source?.isPublic ?? true);
  const [slug, setSlug] = useState(source?.slug ?? "");
  const [tracks, setTracks] = useState<EditorFormTrack[]>(
    source?.tracks?.map((track) => trackToDraft(track, mix ? "manual" : "ai")) ?? []
  );
  const [draft, setDraft] = useState<EditorFormTrack>(emptyDraft());
  const draggedTrack = useRef<number | null>(null);
  const [previewTrackIndex, setPreviewTrackIndex] = useState<number | null>(null);
  const [finderTab, setFinderTab] = useState<"youtube" | "musicbrainz">("youtube");
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [manualTrackOpen, setManualTrackOpen] = useState(false);
  const { exhausted, payer, setCredit, notice: usageNotice, updateUsage } = usePlaylistUsage();
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiBusyMode, setAiBusyMode] = useState<EditorAiMode | null>(null);
  const [hasAiSuggestions, setHasAiSuggestions] = useState(Boolean(initialDraft && !mix));
  const [aiStatus, setAiStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const aiBusy = aiBusyMode !== null;

  const latestFormRef = useRef<EditorFormSnapshot>({
    title,
    description,
    genre,
    vibe,
    useCase,
    slug,
    creators,
    sourceUrl,
    djPersona,
    tracks,
  });
  latestFormRef.current = {
    title,
    description,
    genre,
    vibe,
    useCase,
    slug,
    creators,
    sourceUrl,
    djPersona,
    tracks,
  };

  function handleFieldEdit(
    field: EditableMetadataField,
    value: string,
    setter: (next: string) => void
  ) {
    setter(value);
    if (requestInFlightRef.current) {
      editedDuringRequestRef.current.add(field);
    }
    if (value.trim()) {
      manualFieldsRef.current.add(field);
    } else if (!requestInFlightRef.current) {
      manualFieldsRef.current.delete(field);
    }
  }

  useEffect(() => () => aiAbortRef.current?.abort(), []);

  const addedYoutubeVideoIds = useMemo(() => {
    const ids = new Set<string>();
    for (const track of tracks) {
      const fromUrl =
        youtubeVideoId(track.youtubeUrl) ||
        youtubeVideoId(track.listenUrl) ||
        youtubeVideoId(track.embedIframeUrl);
      if (fromUrl) ids.add(fromUrl);
      if (track.musicbrainzId?.startsWith("yt:")) {
        const raw = track.musicbrainzId.slice(3).trim();
        if (raw) ids.add(raw);
      }
    }
    return ids;
  }, [tracks]);

  function addYoutubeMatch(match: YoutubeSongMatch) {
    const nextTrack: EditorFormTrack = {
      ...emptyDraft(),
      title: match.title || match.rawTitle || "Untitled track",
      artist: match.artist || match.channelTitle || "YouTube",
      duration: match.duration ?? "",
      youtubeUrl: match.watchUrl,
      listenUrl: match.watchUrl,
      embedSourceKind: "youtube",
      embedIframeUrl: match.embedUrl,
      musicbrainzId: `yt:${match.videoId}`,
      origin: "manual",
    };
    setTracks((current) => {
      const alreadyAdded = current.some((track) => {
        const existingId =
          youtubeVideoId(track.youtubeUrl) ||
          youtubeVideoId(track.listenUrl) ||
          youtubeVideoId(track.embedIframeUrl) ||
          (track.musicbrainzId?.startsWith("yt:") ? track.musicbrainzId.slice(3).trim() : "");
        return existingId === match.videoId;
      });
      return alreadyAdded ? current : [...current, nextTrack];
    });
    setError("");
  }

  function applyYoutubeMatch(match: YoutubeSongMatch) {
    setDraft((current) => ({
      ...current,
      title: match.title || current.title,
      artist: match.artist || current.artist,
      duration: match.duration || current.duration,
      youtubeUrl: match.watchUrl,
      listenUrl: match.watchUrl,
      embedSourceKind: "youtube",
      embedIframeUrl: match.embedUrl,
      musicbrainzId: current.musicbrainzId || `yt:${match.videoId}`,
    }));
    setManualTrackOpen(true);
    setError("");
  }

  function applyMb(recording: MbRecording) {
    setDraft((current) => ({
      ...current,
      title: recording.title || current.title,
      artist: recording.artistCredit || current.artist,
      releaseYear: recording.firstReleaseDate ? recording.firstReleaseDate.slice(0, 4) : current.releaseYear,
      releaseDate: recording.firstReleaseDate || current.releaseDate,
      albumTitle: recording.releaseTitles?.[0] || current.albumTitle,
      musicbrainzId: recording.id,
      musicbrainzUrl: recording.url,
      listenUrl: current.listenUrl && !isYoutubeSearchUrl(current.listenUrl)
        ? current.listenUrl
        : buildYoutubeSearchUrl(recording.title, recording.artistCredit)
    }));
    setManualTrackOpen(true);
    if (!draft.listenUrl || isYoutubeSearchUrl(draft.listenUrl)) {
      findListeningLink({
        musicbrainzId: recording.id,
        title: recording.title,
        artist: recording.artistCredit,
        albumTitle: recording.releaseTitles?.[0] ?? ""
      });
    }
  }

  function findListeningLink(recording: Pick<EditorFormTrack, "musicbrainzId" | "title" | "artist" | "albumTitle">) {
    const params = new URLSearchParams({
      findLink: "1",
      recordingId: recording.musicbrainzId,
      title: recording.title,
      artist: recording.artist,
      album: recording.albumTitle
    });
    void fetch(`${APP_BASE}/api/musicbrainz/recordings?${params}`)
      .then((response) => response.ok ? response.json() : null)
      .then((result: { listenUrl?: string } | null) => {
        const listenUrl = result?.listenUrl;
        if (!listenUrl) return;
        const applyListeningLink = (track: EditorFormTrack): EditorFormTrack =>
          track.musicbrainzId === recording.musicbrainzId && track.title === recording.title &&
          track.artist === recording.artist && (!track.listenUrl || isYoutubeSearchUrl(track.listenUrl))
            ? { ...track, listenUrl }
            : track;
        setDraft(applyListeningLink);
        setTracks((current) => current.map(applyListeningLink));
      }).catch(() => {});
  }

  function withListeningLink(track: EditorFormTrack): EditorFormTrack {
    return {
      ...track,
      listenUrl: track.listenUrl || buildYoutubeSearchUrl(track.title, track.artist),
      origin: "manual",
    };
  }

  function addDraftTrack() {
    if (!draft.title.trim() || !draft.artist.trim()) {
      setError("Each track needs a title and artist.");
      return;
    }
    setTracks((current) => [...current, withListeningLink(draft)]);
    if (!draft.musicbrainzId && !draft.youtubeUrl && !draft.creativeTvUrl && !draft.embedIframeUrl &&
      (!draft.listenUrl || isYoutubeSearchUrl(draft.listenUrl))) findListeningLink(draft);
    setDraft(emptyDraft());
    setError("");
  }

  function moveTrack(index: number, next: number) {
    if (index === next || index >= tracks.length) return;
    if (next < 0 || next >= tracks.length) return;
    setPreviewTrackIndex((active) => {
      if (active === null) return null;
      if (active === index) return next;
      if (index < active && active <= next) return active - 1;
      if (next <= active && active < index) return active + 1;
      return active;
    });
    setTracks((current) => {
      const copy = [...current];
      const [item] = copy.splice(index, 1);
      copy.splice(next, 0, item);
      return copy;
    });
  }

  function removeTrack(index: number) {
    setTracks((current) => current.filter((_, i) => i !== index));
    setPreviewTrackIndex((current) => {
      if (current == null) return null;
      if (current === index) return null;
      if (current > index) return current - 1;
      return current;
    });
  }

  async function fillWithAi(mode: EditorAiMode = "fill") {
    if (aiBusy || exhausted) return;
    const note = aiPrompt.trim();
    const requestSnapshot = latestFormRef.current;
    const hasSeed =
      Boolean(note) ||
      Boolean(requestSnapshot.title.trim()) ||
      Boolean(requestSnapshot.genre.trim()) ||
      Boolean(requestSnapshot.description.trim()) ||
      Boolean(requestSnapshot.vibe.trim()) ||
      Boolean(requestSnapshot.useCase.trim()) ||
      Boolean(requestSnapshot.sourceUrl.trim()) ||
      Boolean(requestSnapshot.creators.trim()) ||
      requestSnapshot.tracks.length > 0;
    if (!hasSeed) {
      setAiStatus("Describe a vibe, enter a playlist name, or add a track first.");
      return;
    }

    const payload = buildCompactAiDraftPayload({
      snapshot: requestSnapshot,
      note,
      mode,
    });

    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    requestInFlightRef.current = true;
    editedDuringRequestRef.current = new Set();
    setAiBusyMode(mode);
    setAiStatus(
      mode === "regenerate"
        ? "Regenerating suggestions with Mixtape Agent…"
        : "Filling playlist details with Mixtape Agent…"
    );
    setError("");

    try {
      const response = await fetch(`${APP_BASE}/api/agent/create-playlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      updateUsage(response);
      const data = await readJson<{ reply?: string; draft?: MixInput | null }>(response);
      if (controller.signal.aborted) return;
      if (!response.ok) {
        throw new Error(data.error ?? "Could not fill playlist details right now.");
      }
      const next = data.draft;
      if (!next) {
        setAiStatus(data.reply || "Could not generate a draft from that note. Try adding a bit more detail.");
        return;
      }

      const mappedTracks = Array.isArray(next.tracks)
        ? next.tracks.map(assistantTrackToDraft)
        : [];
      const liveSnapshot = latestFormRef.current;
      const merged = mergeAiDraftIntoEditorState({
        live: liveSnapshot,
        manualFields: manualFieldsRef.current,
        inFlightEditedFields: editedDuringRequestRef.current,
        nextDraft: next,
        mappedTracks,
        mode,
      });

      const applyField = (
        field: EditableMetadataField,
        setter: (updater: (current: string) => string) => void
      ) => {
        const candidate = merged.nextValues[field];
        if (!candidate) return;
        setter((current) => {
          if (editedDuringRequestRef.current.has(field)) return current;
          const trimmed = current.trim();
          if (mode === "fill") {
            if (field === "djPersona") {
              return !manualFieldsRef.current.has("djPersona") && (!trimmed || trimmed === "Velvet Static")
                ? candidate
                : current;
            }
            return trimmed ? current : candidate;
          }
          return manualFieldsRef.current.has(field) ? current : candidate;
        });
      };

      applyField("title", setTitle);
      applyField("description", setDescription);
      applyField("genre", setGenre);
      applyField("vibe", setVibe);
      applyField("useCase", setUseCase);
      applyField("slug", setSlug);
      applyField("creators", setCreators);
      applyField("djPersona", setDjPersona);

      if (mappedTracks.length > 0) {
        setTracks((currentTracks) => mergeTracksForEditor(currentTracks, mappedTracks, mode).nextTracks);
      }

      if (merged.filledFieldCount > 0 || merged.addedTrackCount > 0 || mappedTracks.length > 0) {
        setHasAiSuggestions(true);
      }

      const keptManualCount = liveSnapshot.tracks.filter((track) => track.origin !== "ai").length;
      const parts = [
        merged.filledFieldCount > 0
          ? `${merged.filledFieldCount} detail${merged.filledFieldCount === 1 ? "" : "s"}`
          : "",
        merged.addedTrackCount > 0
          ? `${merged.addedTrackCount} track${merged.addedTrackCount === 1 ? "" : "s"}`
          : "",
      ].filter(Boolean);

      if (mode === "regenerate") {
        const keptNote =
          keptManualCount > 0
            ? ` (kept your ${keptManualCount} manual track${keptManualCount === 1 ? "" : "s"})`
            : "";
        setAiStatus(
          parts.length > 0
            ? `Regenerated ${parts.join(" and ")}${keptNote} — tweak anything below.`
            : "No fresh suggestions came back — kept your current details and tracks."
        );
      } else {
        setAiStatus(
          parts.length > 0
            ? `Filled ${parts.join(" and ")} — tweak anything below.`
            : "All matching details are already filled in."
        );
      }
      setAiPrompt("");
    } catch (err) {
      if (controller.signal.aborted || (err as Error).name === "AbortError") return;
      setAiStatus((err as Error).message || "Could not fill playlist details right now.");
    } finally {
      if (!controller.signal.aborted) {
        requestInFlightRef.current = false;
        setAiBusyMode(null);
      }
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving.current || !canSave) return;
    if (!title.trim()) {
      setError("Mix title is required.");
      return;
    }

    const pendingTrack = Boolean(draft.title.trim() || draft.artist.trim());
    if (pendingTrack && (!draft.title.trim() || !draft.artist.trim())) {
      setManualTrackOpen(true);
      setError("Enter both a title and an artist for the unfinished track, or clear those fields.");
      return;
    }
    const tracksToSave = pendingTrack ? [...tracks, withListeningLink(draft)] : tracks;
    if (isPublic && tracksToSave.length === 0) {
      setError("Add at least one song before publishing a public playlist (or uncheck Public tape to save a draft).");
      return;
    }
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const payload = {
        title: title.trim(),
        creators: creators.split(",").map((name) => name.trim()).filter(Boolean),
        genre,
        sourceUrl,
        description,
        vibe,
        useCase,
        djPersona,
        coverUrl,
        isPublic,
        slug: slug.trim() || undefined,
        publish: isPublic,
        tracks: tracksToSave.map((track) => ({
          title: track.title,
          artist: track.artist,
          releaseYear: track.releaseYear,
          releaseDate: track.releaseDate,
          albumTitle: track.albumTitle,
          duration: track.duration,
          bpm: track.bpm,
          energy: track.energy,
          moodTags: track.moodTags,
          sceneTags: track.sceneTags,
          youtubeUrl: track.youtubeUrl,
          creativeTvUrl: track.creativeTvUrl,
          listenUrl: track.listenUrl,
          musicbrainzId: track.musicbrainzId,
          musicbrainzUrl: track.musicbrainzUrl,
          embedSourceKind: track.embedSourceKind,
          embedIframeUrl: track.embedIframeUrl,
          notes: track.notes
        }))
      };

      const response = mix
        ? await fetch(`${APP_BASE}/api/mixes/${mix.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          })
        : await fetch(`${APP_BASE}/api/mixes`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });

      const data = await readJson<{ mix: Mix }>(response);
      if (response.status === 401 && !authenticated) {
        login();
        throw new Error("Sign in, then save your playlist again.");
      }
      if (!response.ok || !data.mix) throw new Error(data.error ?? "Could not save the playlist. Your edits are still here.");
      onSaved(data.mix);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const filledOptionalCount = [
    creators.trim(),
    djPersona.trim(),
    vibe.trim(),
    useCase.trim(),
    slug.trim(),
    sourceUrl.trim(),
  ].filter(Boolean).length;

  return (
    <DesignDialog title={mix ? "Edit playlist" : "Create a playlist"} onClose={() => { if (!saving.current) onClose(); }} className="mt-editor-dialog">
      <form className="confirm-modal mixtape-editor-modal" onSubmit={save}>
        <p className="eyebrow">{mix ? "Make it yours" : "Start a new rotation"}</p>

        <div className="editor-ai-bar">
          {usageNotice && <p className="editor-ai-status" role="status">{usageNotice}</p>}
          {exhausted && payer && <PlaylistCheckout key={payer} payer={payer} onCredit={setCredit} />}
          <label className="eyebrow" htmlFor={aiPromptId}>Fill with AI</label>
          <div className="editor-ai-row">
            <input
              id={aiPromptId}
              type="text"
              placeholder="Describe the vibe (e.g. sunny rooftop soul for Saturday brunch)…"
              value={aiPrompt}
              disabled={aiBusy || exhausted}
              onChange={(event) => setAiPrompt(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void fillWithAi();
                }
              }}
            />
            <button
              type="button"
              className="secondary-button"
              disabled={aiBusy || exhausted}
              onClick={() => void fillWithAi("fill")}
            >
              {aiBusyMode === "fill" ? "Filling…" : "Fill with AI"}
            </button>
            {hasAiSuggestions || tracks.some((track) => track.origin === "ai") ? (
              <button
                type="button"
                className="secondary-button editor-ai-regenerate"
                disabled={aiBusy || exhausted}
                title="Refresh AI-suggested details and tracks while keeping your manual edits and tracks."
                onClick={() => void fillWithAi("regenerate")}
              >
                {aiBusyMode === "regenerate" ? "Regenerating…" : "Regenerate suggestions"}
              </button>
            ) : null}
          </div>
          {aiStatus ? <p className="editor-ai-status" role="status">{aiStatus}</p> : null}
        </div>

        <div className="editor-grid">
          <label className="modal-field">
            <span>Playlist name <span aria-hidden="true">*</span></span>
            <input
              onChange={(event) => handleFieldEdit("title", event.target.value, setTitle)}
              required
              type="text"
              value={title}
            />
          </label>
          <label className="modal-field">
            <span>Genre</span>
            <input
              value={genre}
              onChange={(event) => handleFieldEdit("genre", event.target.value, setGenre)}
              placeholder="House, soul, Afro…"
              maxLength={80}
            />
          </label>
        </div>

        <label className="modal-field">
          <span>Description</span>
          <textarea
            onChange={(event) => handleFieldEdit("description", event.target.value, setDescription)}
            placeholder="A sentence or two about the sound — or leave blank and click Fill with AI."
            rows={2}
            value={description}
          />
        </label>

        <details className="editor-disclosure">
          <summary>
            <span>Cover art (optional · CRTVAI)</span>
            {coverUrl ? <span className="editor-disclosure-meta">Cover attached</span> : null}
          </summary>
          <div className="editor-disclosure-body">
            <MixtapeCoverStudio
              title={title}
              currentCoverUrl={coverUrl}
              onUseCover={({ groveUri }) => setCoverUrl(groveUri)}
            />
            {coverUrl ? (
              <div className="mt-cover-attached">
                <span className="editor-field-hint">Attached cover: {coverUrl}</span>
                <button type="button" onClick={() => setCoverUrl("")}>
                  Remove cover
                </button>
              </div>
            ) : null}
          </div>
        </details>

        <details
          className="editor-disclosure"
          open={moreOptionsOpen}
          onToggle={(event) => setMoreOptionsOpen(event.currentTarget.open)}
        >
          <summary>
            <span>More details (optional)</span>
            {filledOptionalCount > 0 ? (
              <span className="editor-disclosure-meta">{filledOptionalCount} filled</span>
            ) : null}
          </summary>
          <div className="editor-disclosure-body">
            <div className="editor-grid">
              <label className="modal-field">
                <span>Creators (optional)</span>
                <input
                  value={creators}
                  onChange={(event) => handleFieldEdit("creators", event.target.value, setCreators)}
                  placeholder="Your name or collaborators, separated by commas"
                  maxLength={2400}
                />
              </label>
              <label className="modal-field">
                <span>DJ persona (optional)</span>
                <input
                  list={djPersonaListId}
                  onChange={(event) => handleFieldEdit("djPersona", event.target.value, setDjPersona)}
                  type="text"
                  value={djPersona}
                />
                <datalist id={djPersonaListId}>
                  {DJ_PERSONAS.map((persona) => (
                    <option key={persona} value={persona} />
                  ))}
                </datalist>
              </label>
            </div>
            <div className="editor-grid">
              <label className="modal-field">
                <span>Vibe / arc (optional)</span>
                <input
                  onChange={(event) => handleFieldEdit("vibe", event.target.value, setVibe)}
                  placeholder="e.g. Warm sunset glow into late-night groove"
                  type="text"
                  value={vibe}
                />
              </label>
              <label className="modal-field">
                <span>Use case (optional)</span>
                <input
                  onChange={(event) => handleFieldEdit("useCase", event.target.value, setUseCase)}
                  placeholder="e.g. Rooftop hangout, dinner party, evening drive"
                  type="text"
                  value={useCase}
                />
              </label>
            </div>
            <label className="modal-field">
              <span>Custom share URL slug (optional)</span>
              <input
                aria-describedby={slugHintId}
                autoCapitalize="none"
                autoCorrect="off"
                onChange={(event) => handleFieldEdit("slug", event.target.value, setSlug)}
                placeholder="Auto-generated from playlist name"
                spellCheck={false}
                type="text"
                value={slug}
              />
              <span className="editor-field-hint" id={slugHintId}>
                Leave blank to auto-generate a share link like /app/m/neon-rooftop.
              </span>
            </label>
            <label className="modal-field">
              <span>External source link (optional)</span>
              <input
                aria-describedby={sourceUrlHintId}
                autoCapitalize="none"
                autoCorrect="off"
                maxLength={2048}
                onChange={(event) => setSourceUrl(event.target.value)}
                onInvalid={() => setMoreOptionsOpen(true)}
                placeholder="https://open.spotify.com/playlist/… or YouTube playlist"
                spellCheck={false}
                type="url"
                value={sourceUrl}
              />
              <span className="editor-field-hint" id={sourceUrlHintId}>
                Optional — only if you’re referencing an existing playlist on Spotify, YouTube, or Apple Music.
              </span>
            </label>
          </div>
        </details>

        <label className="editor-checkbox-field">
          <input checked={isPublic} onChange={(event) => setIsPublic(event.target.checked)} type="checkbox" />
          <span>Public tape — visible on Mixtape (uncheck to save as a private draft)</span>
        </label>

        <div className="editor-tracks">
          <p className="eyebrow">Tracks ({tracks.length})</p>
          <ol className="editor-track-list">
            {tracks.map((track, index) => (
              <li key={`${track.artist}-${track.title}-${index}`}
                onDragOver={(event) => {
                  if (draggedTrack.current !== null) event.preventDefault();
                }}
                onDrop={(event) => {
                  if (draggedTrack.current === null) return;
                  event.preventDefault();
                  moveTrack(draggedTrack.current, index);
                  draggedTrack.current = null;
                }}
              >
                <span draggable title="Drag to reorder"
                  onDragStart={(event) => {
                    draggedTrack.current = index;
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", track.title);
                  }}
                  onDragEnd={() => { draggedTrack.current = null; }}
                >
                  ⠿ {String(index + 1).padStart(2, "0")} {track.title} — {track.artist}
                  {legacyStreamingEditorNote(track) ? ` · ${legacyStreamingEditorNote(track)}` : ""}
                </span>
                <span className="editor-track-actions">
                  <button onClick={() => setPreviewTrackIndex(previewTrackIndex === index ? null : index)} type="button">
                    {previewTrackIndex === index ? "Hide" : "Preview"}
                  </button>
                  <button aria-label={`Move ${track.title} up`} disabled={index === 0} onClick={() => moveTrack(index, index - 1)} type="button">
                    ↑
                  </button>
                  <button aria-label={`Move ${track.title} down`} disabled={index === tracks.length - 1} onClick={() => moveTrack(index, index + 1)} type="button">
                    ↓
                  </button>
                  <button onClick={() => removeTrack(index)} type="button">
                    Remove
                  </button>
                </span>
                {previewTrackIndex === index ? <TrackPreview compact track={track} /> : null}
              </li>
            ))}
          </ol>

          <div className="editor-add-track">
            <div className="mt-finder-tabs" role="tablist" aria-label="Track finder">
              <button
                type="button"
                role="tab"
                aria-selected={finderTab === "youtube"}
                className={finderTab === "youtube" ? "mt-tab-active" : ""}
                onClick={() => setFinderTab("youtube")}
              >
                YouTube Search
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={finderTab === "musicbrainz"}
                className={finderTab === "musicbrainz" ? "mt-tab-active" : ""}
                onClick={() => setFinderTab("musicbrainz")}
              >
                MusicBrainz Metadata
              </button>
            </div>
            {finderTab === "youtube" ? (
              <YoutubeSongSearch
                onAdd={addYoutubeMatch}
                onSelectForEdit={applyYoutubeMatch}
                addedVideoIds={addedYoutubeVideoIds}
              />
            ) : (
              <MusicBrainzLookup onSelect={applyMb} />
            )}

            <details
              className="editor-disclosure"
              open={manualTrackOpen}
              onToggle={(event) => setManualTrackOpen(event.currentTarget.open)}
            >
              <summary><span>Add or edit track links manually (optional)</span></summary>
              <div className="editor-disclosure-body">
                <section className="editor-links-section">
                  <p className="eyebrow">Playback links</p>
                  <div className="editor-grid">
                    <input
                      onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))}
                      aria-label="Song title"
                      placeholder="Title"
                      type="text"
                      value={draft.title}
                    />
                    <input
                      onChange={(event) => setDraft((current) => ({ ...current, artist: event.target.value }))}
                      aria-label="Song artist"
                      placeholder="Artist"
                      type="text"
                      value={draft.artist}
                    />
                  </div>
                  <input
                    onChange={(event) => setDraft((current) => ({ ...current, youtubeUrl: event.target.value }))}
                    onInvalid={() => setManualTrackOpen(true)}
                    aria-label="YouTube playback URL"
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="YouTube URL (playback)"
                    spellCheck={false}
                    type="url"
                    value={draft.youtubeUrl}
                  />
                  <input
                    onChange={(event) => setDraft((current) => ({ ...current, creativeTvUrl: event.target.value }))}
                    onInvalid={() => setManualTrackOpen(true)}
                    aria-label="Creative TV discover URL"
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="Creative TV discover URL"
                    spellCheck={false}
                    type="url"
                    value={draft.creativeTvUrl}
                  />
                  <input
                    onChange={(event) => setDraft((current) => ({ ...current, listenUrl: event.target.value }))}
                    onInvalid={() => setManualTrackOpen(true)}
                    aria-label="Listening URL"
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="Recording link (YouTube, Spotify, Apple Music or SoundCloud)"
                    spellCheck={false}
                    type="url"
                    value={draft.listenUrl}
                  />
                  <input
                    onChange={(event) => setDraft((current) => ({ ...current, embedIframeUrl: event.target.value }))}
                    onInvalid={() => setManualTrackOpen(true)}
                    aria-label="Embed URL"
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="Spotify / SoundCloud / Bandcamp embed URL (optional)"
                    spellCheck={false}
                    type="url"
                    value={draft.embedIframeUrl}
                  />
                  <select aria-label="Playback source"
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        embedSourceKind: event.target.value as EmbedSourceKind
                      }))
                    }
                    value={draft.embedSourceKind}
                  >
                    <option value="youtube">YouTube playback</option>
                    <option value="creativetv">Creative TV</option>
                    <option value="iframe_allowed">Allowed iframe embed</option>
                    <option value="link_only">Link only (no embed)</option>
                  </select>
                </section>

                <div className="editor-grid">
                  <label className="modal-field">
                    <span>Release date</span>
                    <input
                      value={draft.releaseDate}
                      placeholder="YYYY, YYYY-MM, or YYYY-MM-DD"
                      onChange={(event) => setDraft((current) => ({ ...current, releaseDate: event.target.value, releaseYear: event.target.value.slice(0, 4) }))}
                    />
                  </label>
                  <label className="modal-field">
                    <span>Album</span>
                    <input value={draft.albumTitle} onChange={(event) => setDraft((current) => ({ ...current, albumTitle: event.target.value }))} />
                  </label>
                </div>
                <section className="editor-preview-section">
                  <TrackPreview label="Preview track" track={draft} />
                  <button onClick={addDraftTrack} type="button">
                    Add track to tape
                  </button>
                </section>
              </div>
            </details>
          </div>
        </div>

        {error ? <p className="signin-error" role="alert">{error}</p> : null}
        {!canSave && authenticated ? <p role="status">Connecting your Mixtape account…</p> : null}

        <div className="modal-actions">
          <button className="secondary-button" disabled={busy} onClick={onClose} type="button">
            Cancel
          </button>
          {!canSave && !authenticated ? (
            <button disabled={!ready} onClick={login} type="button">Sign in to save</button>
          ) : (
            <button disabled={busy || !canSave} type="submit">
              {busy ? "Saving…" : "Save playlist"}
            </button>
          )}
        </div>
      </form>
    </DesignDialog>
  );
}

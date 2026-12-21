---
name: create-playlist
description: End-to-end guided workflow to collect metadata, extract YouTube track details, handle fan token options, attach a song-related event, and create a playlist.
version: 1.0.0
---

# Create Playlist Workflow

## When to Use
Use this skill whenever a user asks to **create, build, or develop a playlist**.
- **Do not use** for simple informational questions about playlists, editing an unrelated single setting, or general music chat.

## Procedure

### Phase 1: Confirm Scope
1. Restate the task in **one clear sentence** (e.g., *"I'll guide you through gathering the details, tracks, and optional extras needed to create your new playlist."*).
2. Ask the user if anything is unclear before starting the intake.

### Phase 2: Collect Playlist Metadata
Ask the user the following questions. You may group related questions together to keep the conversation smooth, or step through them sequentially:

1. **Playlist Name:** What is the name of the playlist?
2. **Creators:** Who are the creators of the playlist?
3. **Creator URLs:** Please provide the profile or website URLs for each creator.
4. **Cover Image:** Please upload or provide the cover image for the playlist.
5. **Year of Creation:** What is the year of creation?
6. **Fan Token (Optional):** Would the creators like to create a fan token for this playlist?
   - **If Yes:** Provide/link the Creative Finance URL to the agent so it can be attached or initialized.
   - **If No:** Skip to Step 7.

### Phase 3: Add Tracks (YouTube Extraction)
7. **YouTube Links:** Ask for the YouTube links they would like to add to the playlist.
   - For **each** provided YouTube URL, extract and display the following metadata for confirmation:
     - **Artist(s):** Name of the artist or artists
     - **Cover Image:** Thumbnail / cover image URL
     - **Song Title:** Name of the song
     - **Duration:** Song length (e.g., `MM:SS`)
     - **URL:** Canonical YouTube URL

### Phase 4: Optional Events & Consent
8. **Song-Related Events:** Ask if they would like to add an event related to any of the songs.
   - **Constraint:** Limit additions to **one free event only** during playlist creation.
9. **Terms & Conditions:** Ask the user to explicitly confirm that they have agreed to the Terms and Conditions.
   - **Gate:** Do not finalize or create the playlist until agreement is confirmed.

### Phase 5: Create Playlist
10. Present a concise summary of all collected fields (metadata, fan token link if applicable, extracted tracks, optional free event, and T&C confirmation).
11. Execute the playlist creation action.

## Output Schema (Recommended Summary)
When confirming before or after creation, structure the playlist payload cleanly:

```json
{
  "name": "",
  "creators": [
    { "name": "", "url": "" }
  ],
  "cover_image": "",
  "year_of_creation": 2026,
  "fan_token": {
    "enabled": false,
    "creative_finance_url": null
  },
  "tracks": [
    {
      "artists": [],
      "title": "",
      "cover_image": "",
      "length": "",
      "url": ""
    }
  ],
  "event": {
    "enabled": false,
    "is_free": true,
    "details": null
  },
  "terms_accepted": true
}
```

## Pitfalls & Guardrails
- **Destructive / External Actions:** Do not delete files or push to git without explicit permission.
- **No Unverified Claims:** Do not claim a playlist creation step, API call, or extraction works unless you actually ran and verified it.
- **Strict Event Limit:** Enforce the **one free event only** rule—do not allow multiple or paid events in this flow.
- **Consent Gate:** Never proceed to final creation if Terms & Conditions have not been explicitly accepted.
- **Incomplete Extraction:** If a YouTube link fails to yield any required field (artist, cover image, title, length), flag it and ask the user to supply the missing detail manually.

## Verification
- All required metadata fields, at least one valid track with extracted metadata, and T&C confirmation are present.
- Any relevant tests pass.
- The final report clearly confirms the created playlist summary and **lists every changed or created file**.
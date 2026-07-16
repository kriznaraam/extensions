# YouTube Transcript Extractor

A Manifest V3 Chrome/Brave extension that extracts a YouTube video's
transcript with timestamps instantly — no need to press play. Works from a
button injected on the video page, and from the extension popup (current
tab, or any pasted YouTube URL).

## How it works

YouTube embeds the caption track list directly in the watch page's HTML, as
part of a global called `ytInitialPlayerResponse`. Specifically:

```
ytInitialPlayerResponse.captions.playerCaptionsTracklistRenderer.captionTracks
```

is an array of caption tracks, one per available language/kind, each with a
`baseUrl` pointing at YouTube's `timedtext` endpoint, a `languageCode`, and a
`kind` field that is `"asr"` for auto-generated (speech-recognition)
captions and absent for manually authored ones. Fetching a track's `baseUrl`
with `&fmt=json3` appended returns the transcript as JSON: a list of
`events`, each with a start time (`tStartMs`), duration (`dDurationMs`), and
one or more text segments (`segs[].utf8`).

This extension:

1. Fetches the watch page's own HTML (`fetch(watchUrl)`).
2. Extracts the `ytInitialPlayerResponse` JSON with a brace-balanced scan
   (a regex alone isn't safe here — the JSON blob contains nested `{}` inside
   string values, which a naive regex would truncate on).
3. Picks the best caption track (prefers a manually authored track in the
   user's language, then any manual track, then auto-generated).
4. Fetches that track's `baseUrl&fmt=json3` and parses it into
   `{ startMs, durMs, text }` segments.

None of this touches the `<video>` element or requires playback — it is
pure data fetched independently of the player.

### Fallback: YouTube's own transcript panel

YouTube has tightened anti-bot protection on the `timedtext` endpoint during
2025–2026 (a "Proof of Origin Token" / PoToken requirement now appears on
some caption track URLs, which can return an HTTP 200 with an **empty
body** to programmatic requests). When the direct fetch above fails, the
content script (only — this fallback needs a live page, so it isn't
available from the popup's "Paste URL" tab) falls back to:

1. Clicking YouTube's own "Show transcript" button (either the one under
   the description, or via the "⋮ More actions" menu).
2. Waiting for YouTube's native transcript panel
   (`ytd-transcript-segment-list-renderer`) to populate.
3. Scraping the rendered `ytd-transcript-segment-renderer` rows for their
   timestamp and text.

This piggybacks on a request YouTube's own frontend makes with its own
session/token, so it keeps working in cases where a direct fetch is
blocked — at the cost of being slower and dependent on YouTube's current
transcript-panel DOM structure.

## Permissions (Manifest V3)

- `host_permissions: ["https://www.youtube.com/*"]` — required so both the
  popup and the content script can `fetch()` youtube.com cross-origin
  (from the popup) without being blocked by CORS, and so the content script
  can run there at all.
- `permissions: ["activeTab", "scripting"]` — `activeTab` grants the popup
  access to the current tab's URL only after the user opens the popup
  (least-privilege; no broad `tabs` permission needed). `scripting` is
  declared for forward compatibility but the extension currently relies on
  the static `content_scripts` entry rather than programmatic injection.
- No `downloads` permission — the "Download .txt" button always uses a
  `blob:` URL with an `<a download>` link, both in the content script's
  in-page panel and in the popup, so no extra permission is required.
- No `clipboardWrite` permission needed — `navigator.clipboard.writeText()`
  works from both the popup (a secure extension context) and the content
  script (running on the secure `https://www.youtube.com` origin) without
  it.

There is deliberately **no background service worker**: the popup already
has `host_permissions` for youtube.com, so it can fetch and parse transcripts
directly, without relaying through a background script.

## Auto-generated vs. manual captions, and "no captions" videos

- `captionTracks` includes a `kind: "asr"` marker on auto-generated tracks.
  The extension prefers manually authored captions over auto-generated ones
  when both exist (manual captions are typically cleaner), but happily uses
  auto-generated captions if that's all there is. The UI labels the result
  "(auto-generated)" so you know which you got.
- If `captionTracks` is missing or empty, the video has no captions in any
  language, and the extension shows: *"This video has no captions or
  transcript available."*
- If the video is private/deleted/age-restricted, `playabilityStatus.status`
  will not be `"OK"`, and the extension reports that explicitly rather than
  trying to parse captions that don't exist.

## Known fragility

This relies entirely on **unofficial, internal YouTube data structures**,
not a public API — there is no supported alternative for "read a transcript
without playing the video." Concretely:

- **`ytInitialPlayerResponse`'s shape can change without notice.** If
  YouTube renames or restructures `captions.playerCaptionsTracklistRenderer`,
  the primary extraction path breaks until selectors/paths are updated.
- **The `timedtext` endpoint can be blocked or throttled.** As of 2026,
  Google has begun requiring a "Proof of Origin Token" on some caption URLs
  (a query param like `exp=xpe`); requests without a valid token get an
  empty 200 response instead of an error, which is exactly the "TIMEDTEXT
  blocked" case this extension detects and reports (falling back to the
  transcript-panel scrape in the content script).
- **The DOM-fallback selectors are equally unofficial** (`ytd-transcript-*`
  elements, `.segment-timestamp`, `.segment-text`, the "More actions" menu)
  and will need updating whenever YouTube redesigns the transcript panel or
  video-page action bar.
- **No official rate-limit guidance exists.** Heavy, automated, or
  scripted use is far more likely to be throttled/blocked than the
  occasional manual click a real user makes from the page — this extension
  is built for interactive, on-demand use, not bulk scraping.
- If everything above changes, the visible symptom is always one of the
  explicit error messages this extension surfaces (never a silent wrong
  answer) — see `lib/transcript-core.js` error codes: `NO_PLAYER_RESPONSE`,
  `NO_CAPTIONS`, `TIMEDTEXT_BLOCKED`, `UNPLAYABLE`, `FETCH_FAILED`,
  `INVALID_URL`.

## File structure

```
youtube-transcript-extractor/
├── manifest.json          Manifest V3 config
├── lib/
│   └── transcript-core.js Shared extraction logic (video ID parsing, HTML
│                           fetch, ytInitialPlayerResponse parsing, timedtext
│                           fetch/parse, formatting). Loaded by both the
│                           content script and the popup — no build step.
├── content.js              Injected on youtube.com. Adds the floating
│                           "📝 Transcript" button + in-page panel (Shadow
│                           DOM, so YouTube's CSS can't clash with it).
│                           Also handles the transcript-panel DOM fallback
│                           and responds to messages from the popup.
├── popup.html/.css/.js     Extension popup: "Current Tab" and "Paste URL"
│                           tabs, transcript display, copy/download actions.
└── icons/                  16/48/128px icons.
```

## Loading it unpacked for testing

1. Open `chrome://extensions` (or `brave://extensions` in Brave).
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select the `youtube-transcript-extractor/` folder.
5. Open any YouTube video (`https://www.youtube.com/watch?v=...`). A red
   "📝 Transcript" button appears floating near the bottom-right of the
   page — click it to extract the transcript immediately, without playing
   the video.
6. Or click the extension's toolbar icon to open the popup: use **Current
   Tab** to extract from whatever YouTube video is open, or **Paste URL**
   to fetch a transcript for any other video by URL (works even with no
   YouTube tab open).
7. After editing any file, go back to `chrome://extensions` and click the
   refresh icon on the extension's card to reload it.

## Testing notes

This sandbox's network egress is allowlisted and does not include
`youtube.com`, so the live `fetch()` paths could not be exercised
end-to-end from here. What *was* verified locally: video-ID parsing from
every supported URL shape, the brace-balanced JSON extraction against
synthetic HTML containing a nested/tricky JSON blob (including a `}`
character inside a string value, which a naive regex would mis-parse),
manual-vs-auto-generated track preference scoring, and timestamp
formatting — all against Node, with no browser required. Please do a real
test in Chrome/Brave against a few videos (one with manual captions, one
auto-generated-only, one with no captions, one private/unavailable) before
relying on it.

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

This extension tries **three tiers**, in order, stopping at the first that
succeeds. Tiers 1 and 2 both live in `lib/transcript-core.js` and run from
either the content script or the popup; tier 3 is content-script-only.

### Tier 1 — direct `timedtext` fetch

1. Fetch the watch page's own HTML (`fetch(watchUrl)`).
2. Extract the `ytInitialPlayerResponse` JSON with a brace-balanced scan
   (a regex alone isn't safe here — the JSON blob contains nested `{}` inside
   string values, which a naive regex would truncate on).
3. Pick the best caption track from
   `captions.playerCaptionsTracklistRenderer.captionTracks` (prefers a
   manually authored track in the user's language, then any manual track,
   then auto-generated).
4. Fetch that track's `baseUrl&fmt=json3` and parse it into
   `{ startMs, durMs, text }` segments.

This is fast and needs nothing beyond the caption track list. Its
weakness: Google has been rolling out a **"Proof of Origin Token" (PoToken)
requirement** on some caption URLs during 2025–2026 (a query param like
`exp=xpe`). When a track is gated this way, the endpoint returns an **HTTP
200 with an empty body** instead of a normal error — which is exactly what
you hit. Tier 1 detects the empty body and treats it as a failure so it can
fall through to tier 2, rather than reporting a misleading "no transcript."

### Tier 2 — the `youtubei/v1/get_transcript` endpoint

This is the same internal API that fires when a real user clicks YouTube's
own "Show transcript" button — and, per YouTube's current anti-bot
behavior, it is **not** gated by the same PoToken check that blocks tier 1.
Everything it needs is already sitting in the exact same watch-page HTML
fetched for tier 1, so this costs no extra request and no DOM interaction:

1. Extract `ytInitialData`, `INNERTUBE_API_KEY`, and `INNERTUBE_CONTEXT`
   from the HTML (same brace-balanced technique as tier 1).
2. Recursively search `ytInitialData` for any `getTranscriptEndpoint.params`
   value — a *recursive* search rather than a hardcoded path, because
   YouTube reshuffles the nesting around this value far more often than it
   renames the key itself.
3. `POST https://www.youtube.com/youtubei/v1/get_transcript?key=<API_KEY>`
   with `{ context, params }` as the body.
4. Recursively collect every `transcriptSegmentRenderer` in the response
   (again by key, not by path) and read `snippet.runs[].text`, `startMs`,
   `endMs` off each one.

Trade-off: tier 2 returns whichever language YouTube's UI defaults to — it
can't target a specific language the way tier 1's track picker can.

Neither tier 1 nor tier 2 touches the `<video>` element or requires
playback — both are pure data fetches, independent of the player.

### Tier 3 (content script only) — YouTube's own transcript panel

If both fetch-based tiers fail, the content script falls back to driving
YouTube's own UI directly, which only a live tab can do (not available from
the popup's "Paste URL" flow):

1. Click YouTube's own "Show transcript" button (either the one under the
   description, or via the "⋮ More actions" menu).
2. Wait for YouTube's native transcript panel
   (`ytd-transcript-segment-list-renderer`) to populate.
3. Scrape the rendered `ytd-transcript-segment-renderer` rows for their
   timestamp and text.

This is the slowest and most fragile tier (see Known fragility below), but
it's also the most resilient to anti-bot blocking, since it's a real click
that makes YouTube's own frontend do the request with its own session.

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
  tier 1 breaks until that path is updated.
- **The `timedtext` endpoint (tier 1) can be blocked or throttled**, as
  described above (PoToken / `exp=xpe`). This is now common enough that
  tier 2 exists specifically to route around it, not as a rare edge case.
- **The InnerTube API (tier 2) is just as unofficial** — it's YouTube's
  internal web-client API, not a published one, and both the request shape
  (`context`/`params`) and response shape
  (`transcriptSegmentRenderer.snippet.runs[].text`) could change. The
  recursive-by-key-name search (`deepFindAll` in `transcript-core.js`)
  makes this more resilient to nesting changes than a hardcoded path would
  be, but a key rename would still break it.
- **The tier-3 DOM-fallback selectors are equally unofficial**
  (`ytd-transcript-*` elements, `.segment-timestamp`, `.segment-text`, the
  "More actions" menu) and will need updating whenever YouTube redesigns
  the transcript panel or video-page action bar.
- **No official rate-limit guidance exists for any tier.** Heavy,
  automated, or scripted use is far more likely to be throttled/blocked
  than the occasional manual click a real user makes from the page — this
  extension is built for interactive, on-demand use, not bulk scraping.
- If everything above changes, the visible symptom is always one of the
  explicit error messages this extension surfaces (never a silent wrong
  answer) — see `lib/transcript-core.js` error codes: `NO_PLAYER_RESPONSE`,
  `NO_CAPTIONS`, `TIMEDTEXT_BLOCKED` (now covers "both fetch tiers failed"),
  `UNPLAYABLE`, `FETCH_FAILED`, `INVALID_URL`. A successful result also
  carries `sourceTier: 'timedtext' | 'innertube'`, or `sourceFallback: true`
  for the tier-3 DOM scrape, so you can always tell which tier answered.

## File structure

```
youtube-transcript-extractor/
├── manifest.json          Manifest V3 config
├── lib/
│   └── transcript-core.js Shared extraction logic: video ID parsing, HTML
│                           fetch, tier 1 (ytInitialPlayerResponse + direct
│                           timedtext fetch), tier 2 (youtubei/v1/get_transcript
│                           via ytInitialData + INNERTUBE_API_KEY/CONTEXT),
│                           and formatting. Loaded by both the content
│                           script and the popup — no build step.
├── content.js              Injected on youtube.com. Adds the floating
│                           "📝 Transcript" button + in-page panel (Shadow
│                           DOM, so YouTube's CSS can't clash with it).
│                           Also implements tier 3 (transcript-panel DOM
│                           scrape) and responds to messages from the popup.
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
`youtube.com`, so the live `fetch()` paths could not be exercised against
the real site from here. What *was* verified locally, in Node, with no
browser required:

- video-ID parsing from every supported URL shape
- the brace-balanced JSON extraction against synthetic HTML containing a
  nested/tricky JSON blob (including a `}` character inside a string value,
  which a naive regex would mis-parse)
- manual-vs-auto-generated track preference scoring, and timestamp formatting
- tier 2's prerequisite extraction (`ytInitialData`, `INNERTUBE_API_KEY`,
  `INNERTUBE_CONTEXT`, `getTranscriptEndpoint.params`) against synthetic
  HTML mirroring YouTube's real structure
- the full `getTranscriptForUrl` orchestration end-to-end with a mocked
  `fetch`, specifically simulating the PoToken-blocked case (tier 1 returns
  an empty 200 body) and confirming it falls through to tier 2 and returns
  a correct transcript, and separately confirming that when *both* tiers
  fail the function reports `TIMEDTEXT_BLOCKED` (which is what triggers
  tier 3 in the content script)

Please still do a real test in Chrome/Brave against a few videos (one with
manual captions, one auto-generated-only, one with no captions, one
private/unavailable, and ideally one you've confirmed shows the PoToken
symptom) before relying on it.

/**
 * Shared, dependency-free transcript extraction core.
 * Loaded as a plain (non-module) script by content.js and popup.html, so it
 * must not use `window`/`document` directly except inside functions that
 * only ever run in a document context (none of the functions below are).
 *
 * Everything is attached to a single global, YTTranscriptCore, to keep the
 * two execution contexts (content script, popup) in sync without a build
 * step.
 *
 * Three extraction tiers, tried in order (see getTranscriptForUrl):
 *   1. Direct `timedtext` fetch off ytInitialPlayerResponse.captionTracks.
 *      Fast, but as of 2025-2026 YouTube gates some caption tracks behind a
 *      "Proof of Origin Token" (PoToken) check; when that's the case the
 *      endpoint returns an empty HTTP 200 body instead of an error.
 *   2. The `youtubei/v1/get_transcript` endpoint — the same internal API
 *      YouTube's own "Show transcript" button calls. It is NOT gated by the
 *      PoToken check that blocks (1), and everything it needs (API key,
 *      client context, continuation params) is already embedded in the same
 *      watch-page HTML fetched for tier 1, so no extra request or DOM
 *      interaction is required. This tier only returns whatever language
 *      YouTube's UI defaults to — it does not support picking a language.
 *   3. (content.js only) Click YouTube's own transcript UI and scrape the
 *      rendered panel. Last resort; needs a live tab.
 */
(function (root) {
  'use strict';

  // ---- Video ID / URL handling -------------------------------------------------

  function extractVideoId(input) {
    if (!input) return null;
    const trimmed = String(input).trim();

    // Bare 11-char video ID pasted directly.
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;

    let url;
    try {
      url = new URL(trimmed);
    } catch (e) {
      return null;
    }

    const host = url.hostname.replace(/^www\./, '').replace(/^m\./, '');

    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (host === 'youtube.com' || host === 'music.youtube.com') {
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

      const parts = url.pathname.split('/').filter(Boolean);
      const markers = ['shorts', 'embed', 'live'];
      for (let i = 0; i < parts.length; i++) {
        if (markers.includes(parts[i]) && parts[i + 1]) {
          const candidate = parts[i + 1];
          return /^[a-zA-Z0-9_-]{11}$/.test(candidate) ? candidate : null;
        }
      }
    }

    return null;
  }

  function buildWatchUrl(videoId) {
    return 'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId) + '&hl=en';
  }

  // ---- Fetching the watch page ---------------------------------------------

  async function fetchWatchHtml(watchUrl) {
    const res = await fetch(watchUrl, { credentials: 'include' });
    if (!res.ok) {
      const err = new Error('HTTP_' + res.status);
      err.code = 'FETCH_FAILED';
      throw err;
    }
    return res.text();
  }

  // ---- Pulling embedded JSON blobs out of the raw HTML -----------------------

  // Balanced-brace scan, string/escape aware. Regex alone can't safely grab
  // a JSON blob embedded in a much larger HTML document because the JSON
  // itself contains `{`/`}` characters inside strings.
  function extractBalancedJson(text, startIndex) {
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = startIndex; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return text.slice(startIndex, i + 1);
      }
    }
    return null;
  }

  // Finds `<marker> = {...}` (a `var X = {...};` style assignment) and
  // returns the parsed object, or null if the marker or valid JSON isn't
  // found.
  function extractJsonAssignedTo(html, marker) {
    const markerIdx = html.indexOf(marker);
    if (markerIdx === -1) return null;

    const braceIdx = html.indexOf('{', markerIdx);
    if (braceIdx === -1) return null;

    const jsonStr = extractBalancedJson(html, braceIdx);
    if (!jsonStr) return null;

    try {
      return JSON.parse(jsonStr);
    } catch (e) {
      return null;
    }
  }

  // Finds `"<key>":{...}` and returns the parsed object value.
  function extractJsonValueForKey(html, key) {
    const marker = '"' + key + '":';
    const markerIdx = html.indexOf(marker);
    if (markerIdx === -1) return null;

    const braceIdx = html.indexOf('{', markerIdx + marker.length);
    if (braceIdx === -1 || braceIdx > markerIdx + marker.length + 5) return null;

    const jsonStr = extractBalancedJson(html, braceIdx);
    if (!jsonStr) return null;

    try {
      return JSON.parse(jsonStr);
    } catch (e) {
      return null;
    }
  }

  function extractStringValueForKey(html, key) {
    const re = new RegExp('"' + key + '":"([^"]+)"');
    const m = html.match(re);
    return m ? m[1] : null;
  }

  function extractPlayerResponse(html) {
    return extractJsonAssignedTo(html, 'ytInitialPlayerResponse');
  }

  function extractInitialData(html) {
    return extractJsonAssignedTo(html, 'ytInitialData') || extractJsonValueForKey(html, 'ytInitialData');
  }

  function extractInnertubeApiKey(html) {
    return extractStringValueForKey(html, 'INNERTUBE_API_KEY') || extractStringValueForKey(html, 'innertubeApiKey');
  }

  function extractInnertubeContext(html) {
    return extractJsonValueForKey(html, 'INNERTUBE_CONTEXT') || extractJsonValueForKey(html, 'innertubeContext');
  }

  // Recursively collects every value found under a given key name anywhere
  // in a nested object/array. Used instead of hardcoded paths like
  // `a.b.c.d` because YouTube's internal JSON nesting shifts between
  // releases far more often than the key names themselves do.
  function deepFindAll(obj, keyName, results, depth) {
    results = results || [];
    depth = depth || 0;
    if (depth > 60 || !obj || typeof obj !== 'object') return results;
    if (Array.isArray(obj)) {
      for (const item of obj) deepFindAll(item, keyName, results, depth + 1);
      return results;
    }
    for (const k of Object.keys(obj)) {
      if (k === keyName) results.push(obj[k]);
      else deepFindAll(obj[k], keyName, results, depth + 1);
    }
    return results;
  }

  // ---- Caption track selection (tier 1) --------------------------------------

  function getCaptionTracks(playerResponse) {
    return (
      (playerResponse &&
        playerResponse.captions &&
        playerResponse.captions.playerCaptionsTracklistRenderer &&
        playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks) ||
      []
    );
  }

  function trackDisplayName(track) {
    return (
      (track.name && (track.name.simpleText || (track.name.runs && track.name.runs[0] && track.name.runs[0].text))) ||
      track.languageCode
    );
  }

  function pickBestTrack(tracks, preferredLang) {
    if (!tracks || !tracks.length) return null;
    let lang = preferredLang;
    if (!lang) {
      try {
        lang = (root.navigator && root.navigator.language ? root.navigator.language : 'en').split('-')[0];
      } catch (e) {
        lang = 'en';
      }
    }
    lang = String(lang).toLowerCase();

    const score = (t) => {
      const isAsr = t.kind === 'asr';
      const langMatch = (t.languageCode || '').toLowerCase().startsWith(lang);
      let s = 0;
      if (langMatch) s += 2;
      if (!isAsr) s += 1; // prefer manually-authored captions over auto-generated
      return s;
    };

    return tracks.slice().sort((a, b) => score(b) - score(a))[0];
  }

  async function fetchTranscriptJson3(track) {
    const sep = track.baseUrl.includes('?') ? '&' : '?';
    const url = track.baseUrl + sep + 'fmt=json3';

    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) {
      const err = new Error('TIMEDTEXT_HTTP_' + res.status);
      err.code = 'TIMEDTEXT_BLOCKED';
      throw err;
    }

    const text = await res.text();
    if (!text || !text.trim()) {
      const err = new Error('TIMEDTEXT_EMPTY'); // the PoToken-gated case
      err.code = 'TIMEDTEXT_BLOCKED';
      throw err;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      const err = new Error('TIMEDTEXT_PARSE_ERROR');
      err.code = 'TIMEDTEXT_BLOCKED';
      throw err;
    }

    const events = (data.events || []).filter((e) => e.segs && e.segs.length);
    if (!events.length) {
      const err = new Error('TIMEDTEXT_NO_EVENTS');
      err.code = 'TIMEDTEXT_BLOCKED';
      throw err;
    }

    return events
      .map((e) => ({
        startMs: e.tStartMs || 0,
        durMs: e.dDurationMs || 0,
        text: e.segs
          .map((s) => s.utf8 || '')
          .join('')
          .replace(/\n/g, ' ')
          .trim(),
      }))
      .filter((e) => e.text.length > 0);
  }

  // ---- Tier 2: the youtubei/v1/get_transcript endpoint -----------------------

  function findTranscriptParams(initialData) {
    const endpoints = deepFindAll(initialData, 'getTranscriptEndpoint');
    for (const ep of endpoints) {
      if (ep && ep.params) return ep.params;
    }
    return null;
  }

  async function fetchTranscriptViaInnertube(apiKey, context, params) {
    const url = 'https://www.youtube.com/youtubei/v1/get_transcript?key=' + encodeURIComponent(apiKey) + '&prettyPrint=false';
    const headers = { 'Content-Type': 'application/json' };
    const clientName = context && context.client && context.client.clientName;
    const clientVersion = context && context.client && context.client.clientVersion;
    if (clientName) headers['X-Youtube-Client-Name'] = clientName === 'WEB' ? '1' : clientName;
    if (clientVersion) headers['X-Youtube-Client-Version'] = clientVersion;

    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({ context, params }),
    });

    if (!res.ok) {
      const err = new Error('INNERTUBE_HTTP_' + res.status);
      err.code = 'INNERTUBE_BLOCKED';
      throw err;
    }

    let data;
    try {
      data = await res.json();
    } catch (e) {
      const err = new Error('INNERTUBE_PARSE_ERROR');
      err.code = 'INNERTUBE_BLOCKED';
      throw err;
    }

    const segmentRenderers = deepFindAll(data, 'transcriptSegmentRenderer');
    const events = segmentRenderers
      .map((seg) => {
        const text = ((seg.snippet && seg.snippet.runs) || []).map((r) => r.text || '').join('').trim();
        const startMs = parseInt(seg.startMs, 10) || 0;
        const endMs = parseInt(seg.endMs, 10) || 0;
        return { startMs, durMs: Math.max(0, endMs - startMs), text };
      })
      .filter((e) => e.text.length > 0);

    if (!events.length) {
      const err = new Error('INNERTUBE_NO_SEGMENTS');
      err.code = 'INNERTUBE_BLOCKED';
      throw err;
    }

    return events;
  }

  // ---- Top-level orchestration -----------------------------------------------

  async function getTranscriptForUrl(rawUrlOrId, opts) {
    opts = opts || {};
    const videoId = extractVideoId(rawUrlOrId);
    if (!videoId) {
      return { ok: false, errorCode: 'INVALID_URL', error: 'Could not find a YouTube video ID in that input.' };
    }

    const watchUrl = buildWatchUrl(videoId);
    let html;
    try {
      html = await fetchWatchHtml(watchUrl);
    } catch (e) {
      return {
        ok: false,
        errorCode: 'FETCH_FAILED',
        error: 'Could not load the YouTube page for that video. Check your connection and try again.',
      };
    }

    const playerResponse = extractPlayerResponse(html);
    if (!playerResponse) {
      return {
        ok: false,
        errorCode: 'NO_PLAYER_RESPONSE',
        error: 'Could not read video data from the page. YouTube may have changed its page structure.',
      };
    }

    const playability = playerResponse.playabilityStatus && playerResponse.playabilityStatus.status;
    if (playability && playability !== 'OK') {
      return {
        ok: false,
        errorCode: 'UNPLAYABLE',
        error: 'This video is unavailable, private, or age-restricted, so its transcript cannot be read.',
      };
    }

    const tracks = getCaptionTracks(playerResponse);
    const title = (playerResponse.videoDetails && playerResponse.videoDetails.title) || '';

    if (!tracks.length) {
      return {
        ok: false,
        errorCode: 'NO_CAPTIONS',
        error: 'This video has no captions or transcript available.',
      };
    }

    const track = pickBestTrack(tracks, opts.preferredLang);
    const availableLanguages = tracks.map((t) => ({
      code: t.languageCode,
      name: trackDisplayName(t),
      isAsr: t.kind === 'asr',
    }));

    // Tier 1: direct timedtext fetch.
    try {
      const events = await fetchTranscriptJson3(track);
      return {
        ok: true,
        videoId,
        title,
        language: track.languageCode,
        languageName: trackDisplayName(track),
        isAutoGenerated: track.kind === 'asr',
        availableLanguages,
        events,
        sourceTier: 'timedtext',
      };
    } catch (tier1Err) {
      // Fall through to tier 2 below.
    }

    // Tier 2: youtubei/v1/get_transcript, using data from the HTML we
    // already fetched — no extra request or DOM interaction needed.
    try {
      const initialData = extractInitialData(html);
      const apiKey = extractInnertubeApiKey(html);
      const context = extractInnertubeContext(html);
      const params = initialData ? findTranscriptParams(initialData) : null;

      if (!initialData || !apiKey || !context || !params) {
        throw new Error('INNERTUBE_PREREQS_MISSING');
      }

      const events = await fetchTranscriptViaInnertube(apiKey, context, params);
      return {
        ok: true,
        videoId,
        title,
        language: null, // tier 2 returns whatever language YouTube's UI defaults to
        languageName: null,
        isAutoGenerated: null,
        availableLanguages,
        events,
        sourceTier: 'innertube',
      };
    } catch (tier2Err) {
      return {
        ok: false,
        errorCode: 'TIMEDTEXT_BLOCKED',
        error:
          'YouTube blocked the transcript request for this video (this can happen due to anti-bot protection on some videos). Try again in a moment, or use the "📝 Transcript" button on the video page itself, which can fall back to YouTube’s own transcript panel.',
      };
    }
  }

  // ---- Formatting helpers ------------------------------------------------------

  function formatTimestamp(ms) {
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
  }

  function toPlainText(result, opts) {
    opts = opts || {};
    const withTimestamps = opts.withTimestamps !== false;
    const header = result.title ? result.title + '\n' + '='.repeat(result.title.length) + '\n\n' : '';
    const body = result.events
      .map((e) => (withTimestamps ? '[' + formatTimestamp(e.startMs) + '] ' + e.text : e.text))
      .join('\n');
    return header + body;
  }

  root.YTTranscriptCore = {
    extractVideoId,
    buildWatchUrl,
    fetchWatchHtml,
    extractBalancedJson,
    extractJsonAssignedTo,
    extractJsonValueForKey,
    extractPlayerResponse,
    extractInitialData,
    extractInnertubeApiKey,
    extractInnertubeContext,
    deepFindAll,
    getCaptionTracks,
    pickBestTrack,
    fetchTranscriptJson3,
    findTranscriptParams,
    fetchTranscriptViaInnertube,
    getTranscriptForUrl,
    formatTimestamp,
    toPlainText,
  };
})(typeof self !== 'undefined' ? self : this);

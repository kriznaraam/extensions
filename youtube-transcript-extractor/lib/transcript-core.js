/**
 * Shared, dependency-free transcript extraction core.
 * Loaded as a plain (non-module) script by content.js, popup.html, and
 * background.js (via importScripts), so it must not use `window`/`document`
 * directly except inside functions that are only ever called from a
 * document context (none of the functions below are).
 *
 * Everything is attached to a single global, YTTranscriptCore, to keep the
 * three execution contexts (content script, popup, service worker) in sync
 * without a build step.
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

  // ---- Pulling ytInitialPlayerResponse out of the raw HTML -----------------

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

  function extractPlayerResponse(html) {
    const marker = 'ytInitialPlayerResponse';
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

  // ---- Caption track selection ----------------------------------------------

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

  // ---- Fetching + parsing the actual timedtext track -------------------------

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
      const err = new Error('TIMEDTEXT_EMPTY');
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
    if (!tracks.length) {
      return {
        ok: false,
        errorCode: 'NO_CAPTIONS',
        error: 'This video has no captions or transcript available.',
      };
    }

    const track = pickBestTrack(tracks, opts.preferredLang);

    let events;
    try {
      events = await fetchTranscriptJson3(track);
    } catch (e) {
      return {
        ok: false,
        errorCode: 'TIMEDTEXT_BLOCKED',
        error:
          'YouTube blocked the transcript request for this video (this can happen due to anti-bot protection on some videos). Try again in a moment, or use the "Get transcript" button on the video page itself, which can fall back to YouTube’s own transcript panel.',
      };
    }

    return {
      ok: true,
      videoId: videoId,
      title: (playerResponse.videoDetails && playerResponse.videoDetails.title) || '',
      language: track.languageCode,
      languageName: trackDisplayName(track),
      isAutoGenerated: track.kind === 'asr',
      availableLanguages: tracks.map((t) => ({
        code: t.languageCode,
        name: trackDisplayName(t),
        isAsr: t.kind === 'asr',
      })),
      events: events,
    };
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
    extractPlayerResponse,
    getCaptionTracks,
    pickBestTrack,
    fetchTranscriptJson3,
    getTranscriptForUrl,
    formatTimestamp,
    toPlainText,
  };
})(typeof self !== 'undefined' ? self : this);

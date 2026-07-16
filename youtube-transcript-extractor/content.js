/**
 * Injected into every youtube.com page. Adds a floating "Transcript" button
 * that works immediately on page load — it does not touch the <video>
 * element and does not require playback to start.
 *
 * Two extraction strategies, tried in order:
 *   1. Primary: re-fetch the current page's own HTML, pull the caption
 *      track list out of ytInitialPlayerResponse, and hit the timedtext
 *      endpoint directly (see lib/transcript-core.js).
 *   2. Fallback (only available here, not from the popup on an arbitrary
 *      URL): drive YouTube's own "Show transcript" UI and scrape the
 *      rendered panel. This is slower and depends on YouTube's current
 *      DOM/class names (see NOTE below), but it piggybacks on a request
 *      YouTube's own frontend makes, so it keeps working in cases where
 *      the direct timedtext fetch is blocked (e.g. anti-bot / PoToken
 *      enforcement on certain videos).
 */
(function () {
  'use strict';

  if (window.__ytTranscriptExtractorInjected) return;
  window.__ytTranscriptExtractorInjected = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(fn, timeout, interval) {
    timeout = timeout || 6000;
    interval = interval || 200;
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const v = fn();
      if (v) return v;
      await sleep(interval);
    }
    return null;
  }

  function parseTimeToMs(text) {
    const parts = text
      .trim()
      .split(':')
      .map((p) => parseInt(p, 10));
    if (parts.some(isNaN)) return 0;
    let sec = 0;
    for (const p of parts) sec = sec * 60 + p;
    return sec * 1000;
  }

  // ---- Fallback: scrape YouTube's native transcript panel -------------------
  // NOTE(fragility): every selector below is YouTube's internal DOM/class
  // naming (ytd-transcript-*, .segment-timestamp, .segment-text, the
  // "More actions" button, etc). YouTube changes these without notice; if
  // this fallback stops working, open devtools on a video page, open the
  // transcript panel by hand, and re-derive the selectors from
  // `document.querySelector('ytd-transcript-segment-list-renderer')`.
  async function extractViaTranscriptPanelDOM() {
    let panel = document.querySelector('ytd-transcript-segment-list-renderer');

    if (!panel) {
      let openBtn = document.querySelector('ytd-video-description-transcript-section-renderer button');

      if (!openBtn) {
        const moreBtn =
          document.querySelector('#actions button[aria-label="More actions"]') ||
          document.querySelector('#actions-inner ytd-menu-renderer yt-button-shape button') ||
          document.querySelector('ytd-menu-renderer yt-icon-button#button');
        if (moreBtn) {
          moreBtn.click();
          const items = await waitFor(
            () => document.querySelectorAll('tp-yt-paper-listbox ytd-menu-service-item-renderer'),
            3000
          );
          if (items && items.length) {
            const target = Array.from(items).find((el) => /transcript/i.test(el.textContent || ''));
            if (target) target.click();
            else document.body.click(); // close the menu we opened
          }
        }
      } else {
        openBtn.click();
      }

      panel = await waitFor(() => document.querySelector('ytd-transcript-segment-list-renderer'), 6000);
    }

    if (!panel) {
      const err = new Error('TRANSCRIPT_PANEL_NOT_FOUND');
      err.code = 'NO_TRANSCRIPT_UI';
      throw err;
    }

    await waitFor(() => panel.querySelectorAll('ytd-transcript-segment-renderer').length > 0, 4000);
    const segEls = Array.from(panel.querySelectorAll('ytd-transcript-segment-renderer'));
    if (!segEls.length) {
      const err = new Error('TRANSCRIPT_PANEL_EMPTY');
      err.code = 'NO_TRANSCRIPT_UI';
      throw err;
    }

    return segEls
      .map((seg) => {
        const timeText = seg.querySelector('.segment-timestamp')?.textContent?.trim() || '';
        const text = seg.querySelector('.segment-text')?.textContent?.trim() || '';
        return { startMs: parseTimeToMs(timeText), durMs: 0, text };
      })
      .filter((s) => s.text);
  }

  function currentVideoTitle() {
    const el = document.querySelector('h1.ytd-watch-metadata yt-formatted-string') || document.querySelector('h1.title');
    return (el && el.textContent.trim()) || document.title.replace(/ - YouTube$/, '');
  }

  async function runExtraction(preferredLang) {
    const primary = await self.YTTranscriptCore.getTranscriptForUrl(location.href, { preferredLang });
    if (primary.ok) return primary;

    if (primary.errorCode === 'NO_PLAYER_RESPONSE' || primary.errorCode === 'TIMEDTEXT_BLOCKED') {
      try {
        const videoId = self.YTTranscriptCore.extractVideoId(location.href);
        const events = await extractViaTranscriptPanelDOM();
        return {
          ok: true,
          videoId,
          title: currentVideoTitle(),
          language: null,
          languageName: null,
          isAutoGenerated: null,
          availableLanguages: [],
          events,
          sourceFallback: true,
        };
      } catch (e) {
        return primary; // report the original, more specific error
      }
    }

    return primary;
  }

  // ---- UI: floating button + shadow DOM panel --------------------------------

  let shadowHost, shadowRoot, panelEl, statusEl, contentEl;

  function ensureUI() {
    if (shadowHost) return;

    shadowHost = document.createElement('div');
    shadowHost.id = 'yt-transcript-extractor-host';
    shadowHost.style.all = 'initial';
    document.documentElement.appendChild(shadowHost);
    shadowRoot = shadowHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: "Roboto", Arial, sans-serif; }
      .fab {
        position: fixed; right: 20px; bottom: 84px; z-index: 2147483647;
        background: #cc0000; color: #fff; border: none; border-radius: 24px;
        padding: 10px 16px; font-size: 13px; font-weight: 600; cursor: pointer;
        box-shadow: 0 2px 8px rgba(0,0,0,0.35); display: flex; align-items: center; gap: 6px;
      }
      .fab:hover { background: #a30000; }
      .panel {
        position: fixed; right: 20px; bottom: 130px; z-index: 2147483647;
        width: 380px; max-height: 65vh; background: #0f0f0f; color: #f1f1f1;
        border-radius: 12px; box-shadow: 0 4px 24px rgba(0,0,0,0.5);
        display: none; flex-direction: column; overflow: hidden;
        border: 1px solid #303030;
      }
      .panel.open { display: flex; }
      .panel header {
        padding: 10px 12px; display: flex; align-items: center; justify-content: space-between;
        border-bottom: 1px solid #303030; font-size: 13px; font-weight: 600;
      }
      .panel header button { background: none; border: none; color: #aaa; font-size: 16px; cursor: pointer; }
      .toolbar { display: flex; gap: 6px; padding: 8px 12px; border-bottom: 1px solid #303030; }
      .toolbar button {
        background: #272727; color: #f1f1f1; border: none; border-radius: 16px;
        padding: 6px 10px; font-size: 12px; cursor: pointer;
      }
      .toolbar button:hover { background: #3a3a3a; }
      .toolbar label { margin-left: auto; display: flex; align-items: center; gap: 4px; font-size: 12px; color: #ccc; }
      .body { padding: 10px 12px; overflow-y: auto; font-size: 13px; line-height: 1.5; }
      .status { padding: 12px; font-size: 13px; color: #ccc; }
      .status.error { color: #ff8a80; }
      .seg { margin-bottom: 8px; }
      .seg .ts { color: #3ea6ff; font-variant-numeric: tabular-nums; margin-right: 6px; cursor: pointer; }
      .badge { font-size: 10px; background: #333; color: #ccc; border-radius: 8px; padding: 2px 6px; margin-left: 6px; }
    `;

    panelEl = document.createElement('div');
    panelEl.className = 'panel';
    panelEl.innerHTML = `
      <header>
        <span id="title">Transcript</span>
        <button id="close" title="Close">✕</button>
      </header>
      <div class="toolbar">
        <button id="copy">Copy</button>
        <button id="download">Download .txt</button>
        <label><input type="checkbox" id="ts-toggle" checked /> Timestamps</label>
      </div>
      <div class="status" id="status"></div>
      <div class="body" id="body"></div>
    `;

    const fab = document.createElement('button');
    fab.className = 'fab';
    fab.textContent = '📝 Transcript';
    fab.addEventListener('click', onFabClick);

    shadowRoot.appendChild(style);
    shadowRoot.appendChild(fab);
    shadowRoot.appendChild(panelEl);

    statusEl = panelEl.querySelector('#status');
    contentEl = panelEl.querySelector('#body');

    panelEl.querySelector('#close').addEventListener('click', () => panelEl.classList.remove('open'));
    panelEl.querySelector('#copy').addEventListener('click', copyTranscript);
    panelEl.querySelector('#download').addEventListener('click', downloadTranscript);
    panelEl.querySelector('#ts-toggle').addEventListener('change', renderResult);
  }

  let lastResult = null;

  function setStatus(text, isError) {
    statusEl.textContent = text || '';
    statusEl.className = 'status' + (isError ? ' error' : '');
    statusEl.style.display = text ? 'block' : 'none';
  }

  function renderResult() {
    if (!lastResult || !lastResult.ok) return;
    const withTs = panelEl.querySelector('#ts-toggle').checked;
    contentEl.innerHTML = '';
    lastResult.events.forEach((e) => {
      const div = document.createElement('div');
      div.className = 'seg';
      if (withTs) {
        const ts = document.createElement('span');
        ts.className = 'ts';
        ts.textContent = '[' + self.YTTranscriptCore.formatTimestamp(e.startMs) + ']';
        ts.title = 'Seek to this time';
        ts.addEventListener('click', () => seekTo(e.startMs));
        div.appendChild(ts);
      }
      div.appendChild(document.createTextNode(e.text));
      contentEl.appendChild(div);
    });
  }

  function seekTo(ms) {
    const video = document.querySelector('video');
    if (video) video.currentTime = ms / 1000;
  }

  async function onFabClick() {
    panelEl.classList.add('open');
    contentEl.innerHTML = '';
    panelEl.querySelector('#title').textContent = 'Transcript';
    setStatus('Extracting transcript…', false);
    lastResult = null;

    const result = await runExtraction();
    lastResult = result;

    if (!result.ok) {
      setStatus(result.error, true);
      return;
    }

    let label = result.title || 'Transcript';
    if (result.languageName) {
      label += result.isAutoGenerated ? ` — ${result.languageName} (auto-generated)` : ` — ${result.languageName}`;
    }
    if (result.sourceFallback) label += ' (via transcript panel)';
    panelEl.querySelector('#title').textContent = label;
    setStatus('', false);
    renderResult();
  }

  async function copyTranscript() {
    if (!lastResult || !lastResult.ok) return;
    const withTs = panelEl.querySelector('#ts-toggle').checked;
    const text = self.YTTranscriptCore.toPlainText(lastResult, { withTimestamps: withTs });
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Copied to clipboard.', false);
    } catch (e) {
      setStatus('Could not copy automatically — select the text and copy manually.', true);
    }
  }

  function downloadTranscript() {
    if (!lastResult || !lastResult.ok) return;
    const withTs = panelEl.querySelector('#ts-toggle').checked;
    const text = self.YTTranscriptCore.toPlainText(lastResult, { withTimestamps: withTs });
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeTitle = (lastResult.title || lastResult.videoId || 'transcript').replace(/[\\/:*?"<>|]/g, '_');
    a.href = url;
    a.download = safeTitle + '.txt';
    a.click();
    URL.revokeObjectURL(url);
  }

  function init() {
    if (!/\/(watch|shorts)/.test(location.pathname)) return;
    ensureUI();
  }

  init();

  // Re-init on YouTube's SPA navigation (it doesn't full-reload between videos).
  document.addEventListener('yt-navigate-finish', init);

  // Messages from the popup.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'PING') {
      sendResponse({ ok: true, isWatchPage: /\/(watch|shorts)/.test(location.pathname) });
      return;
    }
    if (msg && msg.type === 'GET_TRANSCRIPT_CURRENT_TAB') {
      runExtraction(msg.preferredLang).then(sendResponse);
      return true; // keep the message channel open for the async response
    }
  });
})();

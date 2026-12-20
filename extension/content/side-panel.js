/**
 * FlowCapture Recording Widget (Product plan Phase 3b)
 *
 * A floating pill that grows into a step tray — replaces the old 320px
 * full-height side panel. The page stays fully visible while recording.
 *
 * - Pill: brand mark, red recording dot, mm:ss timer, step count,
 *   Pause / Undo / Stop. Draggable; position saved in chrome.storage.local.
 * - Tray: recent step cards with geometry-overlaid thumbnails, delete on hover.
 * - On Stop: progress card ("Uploading n of m") → success card (Open guide).
 * - Shadow DOM host (same id as before, so screenshot-hiding keeps working);
 *   styles live in content/widget.css, loaded into the shadow root.
 * - Shows ONLY in tabs that are part of the recording scope.
 */

(function () {
  if (window.__flowCaptureSidePanel) return;
  window.__flowCaptureSidePanel = true;

  const PANEL_HOST_ID = 'flowcapture-side-panel-host';
  const POS_KEY = 'flowcapture_widget_pos';
  const ACCENT = '#6366f1';

  let host = null;
  let root = null; // shadow root
  let els = {}; // cached elements
  let port = null;

  // session state
  let state = {
    status: 'idle',
    isCapturing: false,
    isPaused: false,
    stepCount: 0,
    steps: [],
    captureStartedAt: null,
    pausedElapsedMs: 0,
    authExpired: false,
    inScope: false,
  };
  let lastGuideUrl = null; // editor URL, remembered before the session resets
  let timerInterval = null;
  let trayOpen = false;
  let successTimeout = null;
  let dismissed = false; // user hid the widget on this tab (X); background remembers it

  // clientStepId → small thumbnail data URL (downscaled locally; full frames
  // are never kept here)
  const thumbs = new Map();
  const THUMB_LIMIT = 60;

  /* ── Utilities ─────────────────────────────────────────────────────────── */

  function fmtTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function esc(str) {
    const d = document.createElement('div');
    d.textContent = str ?? '';
    return d.innerHTML;
  }

  function hostnameOf(url) {
    try { return new URL(url).hostname; } catch { return ''; }
  }

  function pageIsDark() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return false;
      // relative luminance, quick form
      const lum = (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255;
      return lum < 0.45;
    } catch { return false; }
  }

  function send(type, data = {}) {
    try {
      const p = chrome.runtime.sendMessage({ type, data });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* extension reloaded */ }
  }

  /** Downscale a screenshot data URL to a tray thumbnail (~224px wide). */
  async function makeThumb(dataUrl) {
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const bmp = await createImageBitmap(blob);
      const scale = Math.min(1, 224 / bmp.width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bmp.width * scale);
      canvas.height = Math.round(bmp.height * scale);
      canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
      bmp.close();
      return canvas.toDataURL('image/jpeg', 0.7);
    } catch { return null; }
  }

  /* ── Markup ────────────────────────────────────────────────────────────── */

  const ICONS = {
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>',
    undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-15-6.7L3 13"/></svg>',
    stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  };

  const WIDGET_HTML = `
    <div class="fc-root fc-hidden" id="fcRoot">
      <div class="fc-tray" id="fcTray">
        <div class="fc-tray-head">
          <span class="fc-tray-title">Captured steps</span>
          <span class="fc-tray-title" id="fcTrayCount"></span>
        </div>
        <div class="fc-steps" id="fcSteps"></div>
      </div>

      <div class="fc-pill" id="fcPill">
        <span class="fc-brand">F</span>
        <span class="fc-dot" id="fcDot"></span>
        <span class="fc-timer" id="fcTimer">00:00</span>
        <button class="fc-count" id="fcCount" title="Show captured steps">
          <span class="fc-ripple" id="fcRipple"></span>
          <span id="fcCountNum">0</span>
          <span class="fc-count-label">steps</span>
        </button>
        <button class="fc-btn" id="fcPause" title="Pause recording">${ICONS.pause}</button>
        <button class="fc-btn" id="fcUndo" title="Undo last step">${ICONS.undo}</button>
        <button class="fc-btn fc-btn-stop" id="fcStop" title="Stop and save">${ICONS.stop}</button>
        <button class="fc-btn" id="fcClose" title="Hide widget (recording continues)">${ICONS.x}</button>
      </div>

      <div class="fc-card fc-hidden" id="fcProgress">
        <div class="fc-card-title">Saving your flow…</div>
        <div class="fc-card-sub" id="fcProgressText">Uploading steps</div>
        <div class="fc-progress"><div class="fc-progress-bar" id="fcProgressBar"></div></div>
      </div>

      <div class="fc-card fc-hidden" id="fcDone">
        <div class="fc-card-title">Flow captured ✓</div>
        <div class="fc-card-sub" id="fcDoneText"></div>
        <button class="fc-primary" id="fcOpenGuide">Open guide</button>
      </div>
    </div>
  `;

  /* ── Injection ─────────────────────────────────────────────────────────── */

  // LAZY (plan: "When the widget may appear"): this script is registered on
  // <all_urls> but stays inert — no DOM, no stylesheet fetch, no port — until
  // this tab actually needs the widget (it's part of an active recording, or
  // the user explicitly toggled it).
  let injected = false;
  let injecting = null;

  function ensureInjected() {
    if (injected) return Promise.resolve();
    if (!injecting) {
      injecting = (async () => {
        await inject();
        connectPort();
        injected = true;
      })();
    }
    return injecting;
  }

  async function inject() {
    const existing = document.getElementById(PANEL_HOST_ID);
    if (existing) existing.remove();

    host = document.createElement('div');
    host.id = PANEL_HOST_ID;
    host.setAttribute('data-flowcapture-panel', 'true');
    root = host.attachShadow({ mode: 'open' });

    // Styles: constructed stylesheet from content/widget.css
    try {
      const cssUrl = chrome.runtime.getURL('content/widget.css');
      const cssText = await (await fetch(cssUrl)).text();
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(cssText);
      root.adoptedStyleSheets = [sheet];
    } catch (e) {
      console.warn('[FlowCapture] Widget stylesheet failed to load:', e?.message);
    }

    const container = document.createElement('div');
    container.innerHTML = WIDGET_HTML;
    root.appendChild(container);

    document.documentElement.appendChild(host);

    els = {
      root: root.getElementById('fcRoot'),
      tray: root.getElementById('fcTray'),
      traySteps: root.getElementById('fcSteps'),
      trayCount: root.getElementById('fcTrayCount'),
      pill: root.getElementById('fcPill'),
      dot: root.getElementById('fcDot'),
      timer: root.getElementById('fcTimer'),
      count: root.getElementById('fcCount'),
      countNum: root.getElementById('fcCountNum'),
      ripple: root.getElementById('fcRipple'),
      pause: root.getElementById('fcPause'),
      undo: root.getElementById('fcUndo'),
      stop: root.getElementById('fcStop'),
      close: root.getElementById('fcClose'),
      progress: root.getElementById('fcProgress'),
      progressText: root.getElementById('fcProgressText'),
      progressBar: root.getElementById('fcProgressBar'),
      done: root.getElementById('fcDone'),
      doneText: root.getElementById('fcDoneText'),
      openGuide: root.getElementById('fcOpenGuide'),
    };

    if (pageIsDark()) els.root.classList.add('fc-dark');

    await restorePosition();
    wireEvents();
  }

  /* ── Position / drag ───────────────────────────────────────────────────── */

  function applyPosition(pos) {
    if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
      const x = Math.min(Math.max(pos.x, 8), window.innerWidth - 120);
      const y = Math.min(Math.max(pos.y, 8), window.innerHeight - 70);
      els.root.style.left = `${x}px`;
      els.root.style.top = `${y}px`;
      els.root.style.bottom = 'auto';
      els.root.style.transform = 'none';
    } else {
      // Default: bottom-centre
      els.root.style.left = '50%';
      els.root.style.bottom = '20px';
      els.root.style.top = 'auto';
      els.root.style.transform = 'translateX(-50%)';
    }
  }

  async function restorePosition() {
    try {
      const data = await chrome.storage.local.get(POS_KEY);
      applyPosition(data?.[POS_KEY] || null);
    } catch { applyPosition(null); }
  }

  function wireDrag() {
    let dragging = false;
    let offX = 0;
    let offY = 0;

    els.pill.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return; // buttons aren't drag handles
      dragging = true;
      const r = els.root.getBoundingClientRect();
      offX = e.clientX - r.left;
      offY = e.clientY - r.top;
      els.pill.setPointerCapture(e.pointerId);
    });

    els.pill.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      applyPosition({ x: e.clientX - offX, y: e.clientY - offY });
    });

    els.pill.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try { els.pill.releasePointerCapture(e.pointerId); } catch {}
      const r = els.root.getBoundingClientRect();
      try { chrome.storage.local.set({ [POS_KEY]: { x: r.left, y: r.top } }); } catch {}
    });
  }

  /* ── Events ────────────────────────────────────────────────────────────── */

  function wireEvents() {
    wireDrag();

    els.count.addEventListener('click', (e) => {
      e.stopPropagation();
      setTray(!trayOpen);
    });

    els.pause.addEventListener('click', (e) => {
      e.stopPropagation();
      send(state.isPaused ? 'RESUME_CAPTURE' : 'PAUSE_CAPTURE');
    });

    els.undo.addEventListener('click', (e) => {
      e.stopPropagation();
      send('UNDO_LAST_STEP');
    });

    els.stop.addEventListener('click', (e) => {
      e.stopPropagation();
      send('STOP_CAPTURE');
    });

    els.close.addEventListener('click', (e) => {
      e.stopPropagation();
      // Dismissal is remembered in the background (per tab) until the next
      // explicit Start — the widget must not reappear on the next page load.
      dismissed = true;
      send('WIDGET_DISMISSED');
      hideAll();
    });

    els.openGuide.addEventListener('click', () => {
      if (lastGuideUrl) window.open(lastGuideUrl, '_blank');
      hideAll();
    });

    // Esc or a click on the page closes the tray
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && trayOpen) setTray(false);
    }, true);
    document.addEventListener('mousedown', (e) => {
      if (trayOpen && !e.composedPath().includes(host)) setTray(false);
    }, true);
  }

  function setTray(open) {
    trayOpen = open;
    els.tray.classList.toggle('fc-open', open);
    if (open) renderSteps();
  }

  /* ── Rendering ─────────────────────────────────────────────────────────── */

  function showPill() {
    els.root.classList.remove('fc-hidden');
    els.pill.classList.remove('fc-hidden');
    els.progress.classList.add('fc-hidden');
    els.done.classList.add('fc-hidden');
  }

  function showProgress() {
    els.root.classList.remove('fc-hidden');
    els.pill.classList.add('fc-hidden');
    els.tray.classList.remove('fc-open');
    trayOpen = false;
    els.progress.classList.remove('fc-hidden');
    els.done.classList.add('fc-hidden');
  }

  function showDone(stepCount) {
    els.root.classList.remove('fc-hidden');
    els.pill.classList.add('fc-hidden');
    els.progress.classList.add('fc-hidden');
    els.done.classList.remove('fc-hidden');
    els.doneText.textContent = `${stepCount} step${stepCount === 1 ? '' : 's'} saved. Descriptions are being written.`;
    clearTimeout(successTimeout);
    successTimeout = setTimeout(hideAll, 12000);
  }

  function hideAll() {
    els.root.classList.add('fc-hidden');
    els.tray.classList.remove('fc-open');
    trayOpen = false;
  }

  function startTimer() {
    stopTimer();
    timerInterval = setInterval(renderTimer, 1000);
    renderTimer();
  }

  function stopTimer() {
    if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
  }

  function renderTimer() {
    if (!els.timer) return;
    let ms = 0;
    if (state.isPaused) ms = state.pausedElapsedMs || 0;
    else if (state.captureStartedAt) ms = Date.now() - state.captureStartedAt;
    els.timer.textContent = fmtTime(ms);
  }

  function ripple() {
    if (!els.ripple) return;
    els.ripple.classList.remove('fc-run');
    // restart the one-shot animation
    void els.ripple.offsetWidth;
    els.ripple.classList.add('fc-run');
  }

  function renderSteps() {
    if (!els.traySteps) return;
    const steps = [...(state.steps || [])].sort((a, b) => b.order - a.order);
    els.trayCount.textContent = `${state.stepCount} total`;
    els.traySteps.innerHTML = steps.map((s) => {
      const thumb = thumbs.get(s.clientStepId);
      const geo = s.elementMetadata;
      let box = '';
      if (thumb && geo?.rect && geo?.viewport?.width) {
        const l = (geo.rect.left / geo.viewport.width) * 100;
        const t = (geo.rect.top / geo.viewport.height) * 100;
        const w = (geo.rect.width / geo.viewport.width) * 100;
        const h = (geo.rect.height / geo.viewport.height) * 100;
        box = `<div class="fc-thumb-box" style="left:${l}%;top:${t}%;width:${w}%;height:${h}%"></div>`;
      }
      return `
        <div class="fc-step" data-order="${s.order}">
          <div class="fc-thumb">
            ${thumb ? `<img src="${thumb}" alt="">${box}` : `<div class="fc-thumb-empty">${esc(s.actionType || 'step')}</div>`}
          </div>
          <div class="fc-step-main">
            <div class="fc-step-title">${esc(s.title || `Step ${s.order}`)}</div>
            <div class="fc-step-meta">
              <span class="fc-chip-action">${esc(s.actionType || 'click')}</span>
              <span class="fc-host">${esc(hostnameOf(s.url))}</span>
            </div>
          </div>
          <button class="fc-btn fc-step-del" data-del="${s.order}" title="Delete step">${ICONS.trash}</button>
        </div>`;
    }).join('') || '<div class="fc-thumb-empty" style="padding:16px">No steps yet — click around the page</div>';

    els.traySteps.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        send('DELETE_STEP', { order: Number(btn.dataset.del) });
      });
    });
  }

  function render() {
    if (!els.root) return;

    const active = state.isCapturing || state.isPaused;

    if (active && state.inScope) {
      showPill();
      els.root.classList.toggle('fc-paused', state.isPaused);
      els.pause.innerHTML = state.isPaused ? ICONS.play : ICONS.pause;
      els.pause.title = state.isPaused ? 'Resume recording' : 'Pause recording';
      els.countNum.textContent = String(state.stepCount);
      if (trayOpen) renderSteps();
      state.isPaused ? (stopTimer(), renderTimer()) : startTimer();
    } else if (state.status === 'syncing' && state.inScope) {
      stopTimer();
      showProgress();
    } else {
      stopTimer();
      // Success card is shown by the UPLOAD flow / completion handling;
      // otherwise hide entirely (IDLE or out-of-scope tab).
      if (els.done.classList.contains('fc-hidden')) hideAll();
    }
  }

  /* ── Background wiring ─────────────────────────────────────────────────── */

  async function onStateUpdate(data) {
    const wasSyncing = state.status === 'syncing';
    const wasInScope = state.inScope;
    const prevCount = state.stepCount;

    const inScope =
      typeof data.forTabId === 'number'
        ? (data.capturedTabs || []).includes(data.forTabId) ||
          (data.pendingTabs || []).includes(data.forTabId)
        : state.inScope;

    state = {
      status: data.status,
      isCapturing: !!data.isCapturing,
      isPaused: !!data.isPaused,
      stepCount: data.stepCount || 0,
      steps: data.steps || [],
      captureStartedAt: data.captureStartedAt || null,
      pausedElapsedMs: data.pausedElapsedMs || 0,
      authExpired: !!data.authExpired,
      inScope,
    };

    if (data.status === 'syncing' && data.apiBaseUrl && data.guideId) {
      lastGuideUrl = `${data.apiBaseUrl}/guides/${data.guideId}/edit`;
    }

    // Dismissal: the background remembers the X per tab until the next Start
    if (typeof data.forTabId === 'number' && Array.isArray(data.dismissedTabs)) {
      dismissed = data.dismissedTabs.includes(data.forTabId);
    }

    const doneCard = wasSyncing && data.status === 'idle' && wasInScope && !dismissed;
    const shouldShow =
      !dismissed &&
      inScope && (state.isCapturing || state.isPaused || state.status === 'syncing');

    // Stay inert: a tab that isn't part of the recording never builds the UI.
    if (!injected && !shouldShow && !doneCard) return;
    await ensureInjected();

    if (dismissed) {
      hideAll();
      return;
    }

    // Session finished uploading → success card, ONLY in the tab that was
    // recording (scope data is cleared by the reset, so use the prior flag).
    if (doneCard) {
      showDone(prevCount);
      return;
    }

    render();
  }

  function onRuntimeMessage(message) {
    switch (message?.type) {
      case 'STATE_UPDATE':
        onStateUpdate(message.data || {});
        break;
      case 'STEP_ADDED':
        if (injected) ripple();
        break;
      case 'UPLOAD_PROGRESS': {
        const d = message.data || {};
        if (els.progressText && d.total) {
          els.progressText.textContent = `Uploading ${Math.min(d.uploaded + d.failed, d.total)} of ${d.total} steps`;
          els.progressBar.style.width = `${Math.round(((d.uploaded + d.failed) / d.total) * 100)}%`;
        }
        break;
      }
      case 'UPLOAD_INCOMPLETE':
        if (els.doneText && !els.done.classList.contains('fc-hidden')) {
          els.doneText.textContent = 'Some steps are still retrying in the background.';
        }
        break;
      case 'AUTH_REQUIRED':
        if (els.progressText) els.progressText.textContent = 'Sign in to FlowCapture to finish saving';
        break;
      case 'TOGGLE_PANEL':
        // Explicit user action — the one case that may build the UI on demand,
        // and it overrides a dismissal (the background clears its flag too).
        dismissed = false;
        ensureInjected().then(() => {
          render();
          setTray(!trayOpen);
        });
        break;
    }
  }

  function connectPort() {
    try {
      port = chrome.runtime.connect({ name: 'flowcapture-side-panel' });
      port.onMessage.addListener((message) => onRuntimeMessage(message));
      port.onDisconnect.addListener(() => {
        port = null;
        setTimeout(connectPort, 1000);
      });
    } catch (_) { /* extension reloaded */ }
  }

  /* ── Local thumbnail hook (called by capture-agent in the same world) ──── */

  window.__fcWidget = {
    async onStepCaptured(step) {
      if (!step?.clientStepId || !step.screenshotDataUrl) {
        ripple();
        return;
      }
      ripple();
      const thumb = await makeThumb(step.screenshotDataUrl);
      if (thumb) {
        thumbs.set(step.clientStepId, thumb);
        while (thumbs.size > THUMB_LIMIT) {
          thumbs.delete(thumbs.keys().next().value);
        }
        if (trayOpen) renderSteps();
      }
    },
  };

  /* ── Boot ──────────────────────────────────────────────────────────────── */

  async function init() {
    if (!document.documentElement) return;
    // Inert until needed: only a message listener + one state query. The DOM,
    // stylesheet and port are created lazily by ensureInjected() the moment
    // this tab is actually part of a recording.
    chrome.runtime.onMessage.addListener((message) => { onRuntimeMessage(message); });
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
      if (res) onStateUpdate(res); // handles page navigation mid-recording
    } catch (_) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

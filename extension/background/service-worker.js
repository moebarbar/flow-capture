/**
 * FlowCapture Background Service Worker
 * Central orchestrator with finite state machine for capture lifecycle
 */

import { MessageTypes, PortNames, CaptureStates, WebAppMessageTypes } from '../shared/messages.js';
import { saveSession, getSession, clearSession, savePendingSteps, getPendingSteps, clearPendingSteps } from '../shared/storage.js';
import { syncManager, SyncStatus } from './sync-manager.js';

// The extension token is a bearer credential; it must only ever be sent to a
// trusted API origin. A page-supplied apiBaseUrl was previously trusted
// verbatim, letting a malicious site exfiltrate the token. Pin the allowlist.
const TRUSTED_API_ORIGINS = [
  'https://flow-capture.opynn.com',
  'http://localhost:5000',
  'http://127.0.0.1:5000',
  'http://0.0.0.0:5000'
];
const DEFAULT_API_ORIGIN = TRUSTED_API_ORIGINS[0];

// Returns a trusted origin for `candidate`, or the default. Never returns an
// untrusted/attacker-controlled origin.
function resolveApiBaseUrl(candidate) {
  if (typeof candidate === 'string' && candidate) {
    try {
      const origin = new URL(candidate).origin;
      if (TRUSTED_API_ORIGINS.includes(origin)) return origin;
    } catch { /* fall through */ }
  }
  return DEFAULT_API_ORIGIN;
}

class CaptureStateMachine {
  constructor() {
    this.state = {
      status: CaptureStates.IDLE,
      guideId: null,
      workspaceId: null,
      apiBaseUrl: '',
      activeTabId: null,
      steps: [],
      stepCounter: 0,
      captureToken: null,
      expiresAt: null,
      panelOpen: true,
      capturedTabs: new Set(),
      pendingTabs: new Map(),
      // Tabs where the user dismissed the widget (X). Cleared on the next
      // explicit Start, so a dismissal never outlives the session it annoyed.
      dismissedTabs: new Set(),
      captureStartedAt: null,
      pausedElapsedMs: 0
    };
    
    this.ports = new Map();
    this.tabContexts = new Map();
  }
  
  addPendingTab(tabId, context = {}) {
    if (!this.state.capturedTabs.has(tabId) && !this.state.pendingTabs.has(tabId)) {
      this.state.pendingTabs.set(tabId, { ...context, injectedAt: Date.now() });
      console.log('[FlowCapture] Tab marked as pending:', tabId);
    }
  }
  
  promotePendingTab(tabId) {
    const pendingContext = this.state.pendingTabs.get(tabId);
    if (pendingContext) {
      this.state.pendingTabs.delete(tabId);
      this.state.capturedTabs.add(tabId);
      
      const existingContext = this.tabContexts.get(tabId) || {};
      
      const defaults = {
        url: '',
        title: '',
        stepCount: 0,
        firstCapturedAt: Date.now()
      };
      
      this.tabContexts.set(tabId, { 
        ...defaults, 
        ...existingContext, 
        ...pendingContext 
      });
      console.log('[FlowCapture] Tab promoted from pending to captured:', tabId);
      return true;
    }
    return false;
  }

  transition(newStatus) {
    const oldStatus = this.state.status;
    this.state.status = newStatus;
    console.log(`[FlowCapture] State: ${oldStatus} -> ${newStatus}`);
    this.broadcastStateUpdate();
  }

  canTransition(from, to) {
    const transitions = {
      [CaptureStates.IDLE]: [CaptureStates.CAPTURING],
      [CaptureStates.CAPTURING]: [CaptureStates.PAUSED, CaptureStates.SYNCING, CaptureStates.IDLE],
      [CaptureStates.PAUSED]: [CaptureStates.CAPTURING, CaptureStates.IDLE],
      [CaptureStates.SYNCING]: [CaptureStates.IDLE]
    };
    return transitions[from]?.includes(to) ?? false;
  }

  getState() {
    const recentSteps = this.state.steps.slice(-10).map(step => ({
      order: step.order,
      clientStepId: step.clientStepId,
      actionType: step.actionType,
      title: step.title,
      description: step.description,
      selector: step.selector,
      url: step.url,
      timestamp: step.timestamp,
      tabId: step.tabId,
      screenshotUrl: step.screenshotUrl,
      // NEVER broadcast data URLs: full-frame PNGs run multiple MB each and
      // this payload is sent on every state change. Thumbnails are rendered
      // in-page by the widget from the step it captured locally.
      screenshotDataUrl: null,
      syncStatus: step.syncStatus,
      elementMetadata: step.elementMetadata
        ? { rect: step.elementMetadata.rect, viewport: step.elementMetadata.viewport, action: step.elementMetadata.action }
        : null
    }));

    return {
      status: this.state.status,
      isCapturing: this.state.status === CaptureStates.CAPTURING,
      isPaused: this.state.status === CaptureStates.PAUSED,
      stepCount: this.state.steps.length,
      steps: recentSteps,
      guideId: this.state.guideId,
      workspaceId: this.state.workspaceId,
      apiBaseUrl: this.state.apiBaseUrl,
      panelOpen: this.state.panelOpen,
      activeTabId: this.state.activeTabId,
      capturedTabs: Array.from(this.state.capturedTabs),
      pendingTabs: Array.from(this.state.pendingTabs.keys()),
      dismissedTabs: Array.from(this.state.dismissedTabs),
      tabContexts: Object.fromEntries(this.tabContexts),
      authExpired: syncManager.authExpired || false,
      captureStartedAt: this.state.captureStartedAt,
      pausedElapsedMs: this.state.pausedElapsedMs
    };
  }

  reset(preserveSession = false) {
    this.state.steps = [];
    this.state.stepCounter = 0;
    this.state.activeTabId = null;
    this.state.capturedTabs.clear();
    this.state.pendingTabs.clear();
    this.state.dismissedTabs.clear(); // a dismissal lasts until the next Start
    this.tabContexts.clear();
    this.state.captureStartedAt = null;
    this.state.pausedElapsedMs = 0;

    if (!preserveSession) {
      this.state.guideId = null;
      this.state.workspaceId = null;
      this.state.captureToken = null;
      this.state.expiresAt = null;
      this.state.sessionNonce = null;
      this.state.requestingAppTabId = null;
    }
  }

  // Serialize the full session so it survives MV3 service-worker termination.
  // Sets/Maps are converted to plain arrays for chrome.storage.
  serialize() {
    return {
      status: this.state.status,
      guideId: this.state.guideId,
      workspaceId: this.state.workspaceId,
      apiBaseUrl: this.state.apiBaseUrl,
      activeTabId: this.state.activeTabId,
      stepCounter: this.state.stepCounter,
      captureToken: this.state.captureToken,
      expiresAt: this.state.expiresAt,
      sessionNonce: this.state.sessionNonce || null,
      requestingAppTabId: this.state.requestingAppTabId || null,
      captureStartedAt: this.state.captureStartedAt,
      pausedElapsedMs: this.state.pausedElapsedMs,
      panelOpen: this.state.panelOpen,
      capturedTabs: Array.from(this.state.capturedTabs),
      pendingTabs: Array.from(this.state.pendingTabs.entries()),
      dismissedTabs: Array.from(this.state.dismissedTabs),
      tabContexts: Array.from(this.tabContexts.entries()),
    };
  }

  // Restore session state from storage after a service-worker restart.
  hydrate(s) {
    if (!s) return;
    this.state.status = s.status ?? CaptureStates.IDLE;
    this.state.guideId = s.guideId ?? null;
    this.state.workspaceId = s.workspaceId ?? null;
    this.state.apiBaseUrl = s.apiBaseUrl ?? '';
    this.state.activeTabId = s.activeTabId ?? null;
    this.state.stepCounter = s.stepCounter ?? 0;
    this.state.captureToken = s.captureToken ?? null;
    this.state.expiresAt = s.expiresAt ?? null;
    this.state.sessionNonce = s.sessionNonce ?? null;
    this.state.requestingAppTabId = s.requestingAppTabId ?? null;
    this.state.captureStartedAt = s.captureStartedAt ?? null;
    this.state.pausedElapsedMs = s.pausedElapsedMs ?? 0;
    this.state.panelOpen = s.panelOpen ?? true;
    this.state.capturedTabs = new Set(s.capturedTabs || []);
    this.state.pendingTabs = new Map(s.pendingTabs || []);
    this.state.dismissedTabs = new Set(s.dismissedTabs || []);
    this.tabContexts = new Map(s.tabContexts || []);
  }
  
  addCapturedTab(tabId, tabInfo = {}) {
    this.state.capturedTabs.add(tabId);
    this.tabContexts.set(tabId, {
      url: tabInfo.url || '',
      title: tabInfo.title || '',
      stepCount: 0,
      firstCapturedAt: Date.now(),
      ...tabInfo
    });
  }
  
  removeCapturedTab(tabId) {
    this.state.capturedTabs.delete(tabId);
    this.tabContexts.delete(tabId);
  }
  
  updateTabContext(tabId, updates) {
    const existing = this.tabContexts.get(tabId) || {};
    this.tabContexts.set(tabId, { ...existing, ...updates });
  }
  
  incrementTabStepCount(tabId) {
    const ctx = this.tabContexts.get(tabId);
    if (ctx) {
      ctx.stepCount = (ctx.stepCount || 0) + 1;
    }
  }

  broadcastStateUpdate() {
    const state = this.getState();
    // Persist the full session on every state change so an MV3 service-worker
    // termination mid-capture never loses the session (status/tabs/ids).
    if (this.state.status === CaptureStates.IDLE) {
      clearSession().catch(() => {});
    } else {
      saveSession(this.serialize()).catch(() => {});
    }
    // Extension pages (the popup) have no tab and no port: reach them via
    // runtime messaging so their step counter/pause state stays live.
    try {
      const p = chrome.runtime.sendMessage({ type: MessageTypes.STATE_UPDATE, data: state });
      if (p && typeof p.catch === 'function') p.catch(() => {}); // no receiver open — fine
    } catch (_) {}
    this.ports.forEach((port) => {
      try {
        const senderTabId = port.sender?.tab?.id;
        port.postMessage({
          type: MessageTypes.STATE_UPDATE,
          data: typeof senderTabId === 'number' ? { ...state, forTabId: senderTabId } : state,
        });
      } catch {}
    });
    broadcastToAllTabs(MessageTypes.STATE_UPDATE, state);
  }

  addStep(step) {
    this.state.stepCounter++;
    step.id = this.state.stepCounter;
    step.order = this.state.stepCounter;
    step.syncStatus = 'pending';
    this.state.steps.push(step);
    return step;
  }

  // After an undo/delete, close the order gap so the uploaded guide is 1..n
  // and the next default title ("Step N") matches its real position.
  renumberSteps() {
    this.state.steps.forEach((s, i) => { s.order = i + 1; });
    this.state.stepCounter = this.state.steps.length;
  }
}

const machine = new CaptureStateMachine();

// On startup: restore auth token, the capture session, and any steps that
// survived a service-worker restart. MV3 kills idle workers aggressively (~30s),
// so this is what keeps a capture alive across the worker's death. Message
// handlers await `hydrationPromise` before acting so a message that arrives
// before restore completes is never dropped.
const hydrationPromise = (async () => {
  try {
    await syncManager.loadStoredToken();

    const [session, pending] = await Promise.all([getSession(), getPendingSteps()]);

    const active = session && (
      session.status === CaptureStates.CAPTURING ||
      session.status === CaptureStates.PAUSED ||
      session.status === CaptureStates.SYNCING
    );
    if (active) {
      machine.hydrate(session);
      if (machine.state.apiBaseUrl && machine.state.guideId) {
        syncManager.configure(machine.state.apiBaseUrl, machine.state.guideId);
        // Resume any uploads that were queued when the worker was killed
        // (e.g. an interrupted stop-time batch), so nothing is left stranded.
        await syncManager.loadOfflineQueue();

        if (session.status === CaptureStates.SYNCING) {
          // The stop-time flush was interrupted. Finish draining the queue, then
          // finalize the capture (transition to IDLE clears the session).
          syncManager.flush().finally(() => {
            clearPendingSteps().catch(() => {});
            machine.transition(CaptureStates.IDLE);
          });
        } else if (syncManager.queue.length > 0) {
          syncManager.processQueue();
          syncManager.startPeriodicSync();
        }
      }
      console.log('[FlowCapture] Restored capture session after SW restart:', machine.state.status);
    }

    if (pending && pending.length > 0) {
      machine.state.steps = pending;
      machine.state.stepCounter = Math.max(
        machine.state.stepCounter,
        ...pending.map((s) => s.order || 0)
      );
      console.log(`[FlowCapture] Recovered ${pending.length} pending steps from storage`);
    }
  } catch (e) {
    console.warn('[FlowCapture] Hydration failed:', e?.message);
  }
})();

chrome.runtime.onInstalled.addListener((details) => {
  console.log('[FlowCapture] Installed:', details.reason);
});

chrome.commands.onCommand.addListener(async (command) => {
  console.log('[FlowCapture] Command received:', command);
  await hydrationPromise;

  if (command === 'toggle-capture') {
    const state = machine.getState();

    if (state.isCapturing || state.isPaused) {
      await stopCapture();
    } else {
      // A keyboard start has no session (guide/workspace/token) — send the
      // user to the app, where the Start flow configures one properly.
      await chrome.tabs.create({ url: `${machine.state.apiBaseUrl || DEFAULT_API_ORIGIN}/dashboard` });
    }
  }
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await hydrationPromise; // state isn't trustworthy until the session is restored
  if (machine.state.status !== CaptureStates.CAPTURING && machine.state.status !== CaptureStates.PAUSED) return;

  const tabId = activeInfo.tabId;
  const previousActiveTabId = machine.state.activeTabId;

  machine.state.activeTabId = tabId;

  // RECORDING SCOPE (Product plan Phase 3): capture ONLY in tabs that were
  // explicitly started or opened from a recorded tab. Switching to an
  // unrelated tab must never pull it into the recording — that's how stray
  // steps from other tabs ended up in guides.
  const isAlreadyActive = machine.state.capturedTabs.has(tabId);
  const isPending = machine.state.pendingTabs.has(tabId);

  if ((isAlreadyActive || isPending) && previousActiveTabId !== tabId) {
    console.log('[FlowCapture] Switched to', isPending ? 'pending' : 'captured', 'tab:', tabId);
    machine.broadcastStateUpdate();
  }
});

// Follow tabs OPENED FROM a recorded tab (target=_blank, window.open): they are
// part of the user's flow. The onUpdated 'complete' listener injects into them
// because they're marked pending here. Unrelated new tabs are ignored.
chrome.tabs.onCreated.addListener(async (tab) => {
  await hydrationPromise;
  if (machine.state.status !== CaptureStates.CAPTURING) return;
  const openerId = tab.openerTabId;
  if (!openerId) return;
  if (!machine.state.capturedTabs.has(openerId) && !machine.state.pendingTabs.has(openerId)) return;
  machine.addPendingTab(tab.id, { url: tab.pendingUrl || tab.url || '', title: tab.title || '', openedFrom: openerId });
  console.log('[FlowCapture] Following child tab opened from recorded tab:', tab.id, '←', openerId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await hydrationPromise;
  if (machine.state.status !== CaptureStates.CAPTURING) return;
  if (changeInfo.status !== 'complete') return;
  
  const isCaptured = machine.state.capturedTabs.has(tabId);
  const isPending = machine.state.pendingTabs.has(tabId);
  
  if (!isCaptured && !isPending) return;
  
  if (tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
    let existingContext = {};
    
    if (isCaptured) {
      existingContext = machine.tabContexts.get(tabId) || {};
      machine.state.capturedTabs.delete(tabId);
    } else {
      existingContext = machine.state.pendingTabs.get(tabId) || {};
      machine.state.pendingTabs.delete(tabId);
    }
    
    try {
      const injectResult = await injectContentScripts(tabId);
      if (injectResult.success) {
        machine.state.pendingTabs.set(tabId, { 
          ...existingContext, 
          url: tab.url, 
          title: tab.title, 
          injectedAt: Date.now() 
        });
        console.log('[FlowCapture] Reinjected after navigation, waiting for READY_FOR_CAPTURE:', tabId, tab.url);
      } else if (!injectResult.skipped) {
        console.log('[FlowCapture] Reinjection failed:', injectResult.error);
      }
    } catch (e) {
      console.log('[FlowCapture] Reinjection failed:', e.message);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await hydrationPromise;
  if (machine.state.pendingTabs.has(tabId)) {
    machine.state.pendingTabs.delete(tabId);
    console.log('[FlowCapture] Pending tab removed:', tabId);
  }
  if (machine.state.capturedTabs.has(tabId)) {
    machine.removeCapturedTab(tabId);
    console.log('[FlowCapture] Tab removed from capture:', tabId);
  }
});

chrome.runtime.onConnect.addListener((port) => {
  console.log('[FlowCapture] Port connected:', port.name);
  machine.ports.set(port.name + '_' + (port.sender?.tab?.id || 'popup'), port);

  port.onMessage.addListener((message) => handlePortMessage(port, message));
  port.onDisconnect.addListener(() => {
    const key = port.name + '_' + (port.sender?.tab?.id || 'popup');
    machine.ports.delete(key);
    console.log('[FlowCapture] Port disconnected:', port.name);
  });

  // Send the initial state AFTER hydration so a content script reconnecting to a
  // freshly-restarted worker isn't told the capture stopped.
  hydrationPromise.then(() => {
    try {
      const senderTabId = port.sender?.tab?.id;
      const state = machine.getState();
      port.postMessage({
        type: MessageTypes.STATE_UPDATE,
        data: typeof senderTabId === 'number' ? { ...state, forTabId: senderTabId } : state,
      });
    } catch { /* port already gone */ }
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse).catch(err => {
    console.error('[FlowCapture] Error:', err);
    sendResponse({ error: err.message });
  });
  return true;
});

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  handleExternalMessage(message, sender).then(sendResponse).catch(err => {
    console.error('[FlowCapture] External error:', err);
    sendResponse({ error: err.message });
  });
  return true;
});

// Shared helper for consistent session handling across all entry points
async function applySessionToMachine(session) {
  if (!session) return false;
  
  // Update machine state
  machine.state.captureToken = session.token || null;
  machine.state.guideId = session.guideId || null;
  machine.state.expiresAt = session.expiresAt || null;
  machine.state.apiBaseUrl = resolveApiBaseUrl(session.apiBaseUrl || machine.state.apiBaseUrl);
  machine.state.workspaceId = session.workspaceId || machine.state.workspaceId || null;

  // Persist the unified serialized session (same shape hydration reads)
  await saveSession(machine.serialize());
  
  // Configure SyncManager so uploads work (for both initial and recovery flows)
  if (machine.state.apiBaseUrl && machine.state.guideId) {
    syncManager.configure(machine.state.apiBaseUrl, machine.state.guideId);

    // Apply extension token immediately if the server included it in the session payload.
    // This avoids async token acquisition races and cross-origin cookie issues.
    if (session.extensionToken) {
      syncManager.setExtensionToken(session.extensionToken);
      await chrome.storage.local.set({ flowcapture_extension_token: session.extensionToken });
      console.log('[FlowCapture] Extension token applied from session payload');
    } else if (!syncManager.extensionToken) {
      // Fallback: try to acquire token via cookie (may fail cross-origin if SameSite not None)
      syncManager.requestExtensionToken().catch(() => {
        console.warn('[FlowCapture] Could not acquire extension token at session apply');
      });
    }
  }
  
  // Broadcast state update to all connected tabs
  machine.broadcastStateUpdate();
  
  return true;
}

async function handlePortMessage(port, message) {
  const { type, data, requestId } = message;
  let response;

  // Ensure the session is restored before handling anything (MV3 restart safety)
  await hydrationPromise;

  try {
    switch (type) {
      case MessageTypes.STEP_CAPTURED:
        response = await handleStepCaptured(data, port.sender?.tab?.id);
        break;
      case MessageTypes.READY_FOR_CAPTURE:
        response = await handleReadyForCapture(data, port.sender?.tab?.id);
        break;
      case MessageTypes.GET_STATE: {
        const s = machine.getState();
        const tid = port.sender?.tab?.id;
        response = typeof tid === 'number' ? { ...s, forTabId: tid } : s;
        break;
      }
      default:
        response = await handleMessage({ type, data }, port.sender);
    }
  } catch (err) {
    response = { error: err.message };
  }
  
  if (requestId) {
    port.postMessage({ type: `${type}_RESPONSE`, data: response, requestId });
  }
}

async function handleMessage(message, sender) {
  const { type, data } = message;

  // Ensure the session is restored before handling anything (MV3 restart safety)
  await hydrationPromise;

  switch (type) {
    case MessageTypes.START_CAPTURE:
      return await startCapture(data);
    
    case MessageTypes.STOP_CAPTURE:
      return await stopCapture();
    
    case MessageTypes.PAUSE_CAPTURE:
      if (machine.canTransition(machine.state.status, CaptureStates.PAUSED)) {
        if (machine.state.captureStartedAt) {
          machine.state.pausedElapsedMs = Date.now() - machine.state.captureStartedAt;
        }
        machine.transition(CaptureStates.PAUSED);
        await broadcastToAllTabs(MessageTypes.PAUSE_CAPTURE);
      }
      return { success: true };
    
    case MessageTypes.RESUME_CAPTURE:
      if (machine.canTransition(machine.state.status, CaptureStates.CAPTURING)) {
        machine.state.captureStartedAt = Date.now() - machine.state.pausedElapsedMs;
        machine.state.pausedElapsedMs = 0;
        machine.transition(CaptureStates.CAPTURING);
        await broadcastToAllTabs(MessageTypes.RESUME_CAPTURE);
      }
      return { success: true };
    
    case MessageTypes.STEP_CAPTURED:
      return await handleStepCaptured(data, sender?.tab?.id);

    case 'UNDO_LAST_STEP': {
      if (machine.state.steps.length === 0) return { success: false, error: 'No steps' };
      const removed = machine.state.steps.pop();
      machine.renumberSteps();
      await savePendingSteps(machine.state.steps.map(s => ({ ...s })));
      machine.broadcastStateUpdate();
      console.log('[FlowCapture] Undid step:', removed.order);
      return { success: true, removedOrder: removed.order, stepCount: machine.state.steps.length };
    }

    case 'DELETE_STEP': {
      const idx = machine.state.steps.findIndex(s => s.order === data?.order);
      if (idx === -1) return { success: false, error: 'Step not found' };
      machine.state.steps.splice(idx, 1);
      machine.renumberSteps();
      await savePendingSteps(machine.state.steps.map(s => ({ ...s })));
      machine.broadcastStateUpdate();
      return { success: true, stepCount: machine.state.steps.length };
    }

    case MessageTypes.SCREENSHOT_REQUEST:
      return await captureScreenshot(sender?.tab?.id);
    
    case MessageTypes.GET_STATE: {
      const s = machine.getState();
      const tid = sender?.tab?.id;
      return typeof tid === 'number' ? { ...s, forTabId: tid } : s;
    }

    case MessageTypes.NAVIGATION:
      console.log('[FlowCapture] Navigation:', data?.url);
      return { success: true };
    
    case MessageTypes.STEP_UPDATED:
    case 'STEP_UPDATED':
      return handleStepUpdated(data);
    
    case MessageTypes.UPDATE_STEP_METADATA:
    case 'UPDATE_STEP_METADATA':
      return handleUpdateStepMetadata(data?.stepIndex, data?.field, data?.value, data?.clientStepId);
    
    case 'GET_SYNC_STATS':
      return syncManager.getStats();
    
    case MessageTypes.SYNC_STEPS:
      return await syncStepsToServer();
    
    case MessageTypes.PING:
      return { pong: true };
    
    case 'PANEL_STATE_CHANGED':
      machine.state.panelOpen = data?.isOpen ?? true;
      return { success: true };
    
    case 'TOGGLE_PANEL': {
      // Per-tab, never broadcast: toggling the widget in one tab must not make
      // it appear on every open page.
      machine.state.panelOpen = !machine.state.panelOpen;
      const targetTab = sender?.tab?.id ??
        (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
      if (targetTab) {
        machine.state.dismissedTabs.delete(targetTab); // explicit open overrides a dismissal
        sendToTab(targetTab, 'TOGGLE_PANEL', {});
      }
      return { success: true, isOpen: machine.state.panelOpen };
    }

    case 'WIDGET_DISMISSED': {
      const tid = sender?.tab?.id;
      if (typeof tid === 'number') {
        machine.state.dismissedTabs.add(tid);
        machine.broadcastStateUpdate();
      }
      return { success: true };
    }
    
    case 'GET_AVAILABLE_TABS':
      try {
        const allTabs = await chrome.tabs.query({});
        const validTabs = allTabs.filter(t => 
          t.url && 
          !t.url.startsWith('chrome://') && 
          !t.url.startsWith('chrome-extension://') &&
          !t.url.startsWith('about:') &&
          !t.url.startsWith('edge://') &&
          !t.url.includes('chrome.google.com/webstore')
        );
        
        const tabsWithMeta = validTabs.map((t) => {
          let description = '';
          try {
            description = new URL(t.url).hostname;
          } catch {
            description = 'Unknown site';
          }
          return {
            id: t.id,
            title: t.title || 'Untitled',
            url: t.url,
            favIconUrl: t.favIconUrl,
            active: t.active,
            windowId: t.windowId,
            description,
            isCapturing: machine.state.capturedTabs.has(t.id),
            isPending: machine.state.pendingTabs.has(t.id)
          };
        });
        
        return { tabs: tabsWithMeta };
      } catch (e) {
        return { tabs: [], error: e.message };
      }
    
    case 'SELECT_TAB_AND_START_CAPTURE':
      if (!data?.tabId) {
        return { success: false, error: 'No tabId provided' };
      }
      
      try {
        const targetTab = await chrome.tabs.get(data.tabId);
        
        await chrome.windows.update(targetTab.windowId, { focused: true });
        
        if (!targetTab.active) {
          await chrome.tabs.update(data.tabId, { active: true });
          
          await new Promise((resolve) => {
            const listener = (activeInfo) => {
              if (activeInfo.tabId === data.tabId) {
                chrome.tabs.onActivated.removeListener(listener);
                resolve();
              }
            };
            chrome.tabs.onActivated.addListener(listener);
            setTimeout(() => {
              chrome.tabs.onActivated.removeListener(listener);
              resolve();
            }, 1000);
          });
        }
        
        if (data.guideId) machine.state.guideId = data.guideId;
        if (data.workspaceId) machine.state.workspaceId = data.workspaceId;
        if (data.apiBaseUrl) machine.state.apiBaseUrl = resolveApiBaseUrl(data.apiBaseUrl);
        if (data.requestingAppTabId) machine.state.requestingAppTabId = data.requestingAppTabId;
        // Apply extension token from popup so steps sync without requiring cookie auth
        if (data.extensionToken) {
          syncManager.setExtensionToken(data.extensionToken);
          await chrome.storage.local.set({ flowcapture_extension_token: data.extensionToken });
        }

        const captureResult = await startCapture({
          tabId: data.tabId,
          highlightColor: data.highlightColor
        });
        
        return captureResult;
      } catch (e) {
        return { success: false, error: e.message };
      }
    
    case 'SELECT_TAB_FOR_CAPTURE':
      if (!data?.tabId) {
        return { success: false, error: 'No tabId provided' };
      }
      if (machine.state.status === CaptureStates.CAPTURING) {
        const tabId = data.tabId;
        const isAlreadyCaptured = machine.state.capturedTabs.has(tabId);
        const isPending = machine.state.pendingTabs.has(tabId);
        
        if (!isAlreadyCaptured && !isPending) {
          try {
            const tab = await chrome.tabs.get(tabId);
            const injectResult = await injectContentScripts(tabId);
            if (injectResult.success) {
              machine.addPendingTab(tabId, { url: tab.url, title: tab.title });
              console.log('[FlowCapture] Tab selected for capture, waiting for READY_FOR_CAPTURE:', tabId);
              return { success: true, tabId: tabId, status: 'pending_ready' };
            } else {
              return { success: false, error: injectResult.error || 'Injection failed' };
            }
          } catch (e) {
            return { success: false, error: e.message };
          }
        } else if (isPending) {
          console.log('[FlowCapture] Tab already pending, waiting for READY_FOR_CAPTURE:', tabId);
          return { success: true, tabId: tabId, status: 'already_pending' };
        }
        return { success: true, tabId: data.tabId, alreadyCapturing: true };
      }
      return await startCapture({ tabId: data.tabId });
    
    case MessageTypes.REQUEST_PERMISSIONS:
      try {
        const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
        return { granted };
      } catch (e) {
        return { granted: false, error: e.message };
      }
    
    case MessageTypes.CHECK_PERMISSIONS:
      try {
        const hasPermission = await chrome.permissions.contains({ origins: ['<all_urls>'] });
        return { hasPermission };
      } catch {
        return { hasPermission: false };
      }
    
    case MessageTypes.SET_SESSION:
      if (message.session) {
        // Use shared helper for consistent session handling
        await applySessionToMachine(message.session);
        console.log('[FlowCapture] Session set:', { guideId: machine.state.guideId });
        return { success: true };
      }
      return { success: false, error: 'No session provided' };
    
    case MessageTypes.CLEAR_SESSION:
      machine.state.captureToken = null;
      machine.state.guideId = null;
      machine.state.expiresAt = null;
      await clearSession();
      console.log('[FlowCapture] Session cleared');
      return { success: true };
    
    case 'CANCEL_TAB_SELECTOR':
      console.log('[FlowCapture] Tab selector cancelled');
      return { success: true };
    
    case 'START_CAPTURE_SESSION_VIA_CONTENT':
      // Handle capture session start from content script (triggered by web app postMessage)
      const sessionInfo = message.data || {};
      
      // Store the requesting tab ID (the tab where the user clicked Start Capture)
      const contentSenderTabId = sender?.tab?.id;
      if (contentSenderTabId) {
        machine.state.requestingAppTabId = contentSenderTabId;
      }
      
      // Use shared helper for consistent session handling (same as SET_SESSION)
      if (sessionInfo.token && sessionInfo.guideId) {
        await applySessionToMachine({
          token: sessionInfo.token,
          guideId: sessionInfo.guideId,
          expiresAt: sessionInfo.expiresAt,
          apiBaseUrl: sessionInfo.apiBaseUrl,
          workspaceId: sessionInfo.workspaceId
        });
        console.log('[FlowCapture] Session applied from content script:', { guideId: sessionInfo.guideId });
      }
      
      // Build tab selector URL
      const tabSelectorUrl = new URL(chrome.runtime.getURL('tab-selector/tab-selector.html'));
      if (machine.state.guideId) tabSelectorUrl.searchParams.set('guideId', machine.state.guideId);
      if (machine.state.workspaceId) tabSelectorUrl.searchParams.set('workspaceId', machine.state.workspaceId);
      if (machine.state.apiBaseUrl) tabSelectorUrl.searchParams.set('apiBaseUrl', machine.state.apiBaseUrl);
      if (contentSenderTabId) tabSelectorUrl.searchParams.set('returnTabId', contentSenderTabId);
      
      try {
        await chrome.tabs.create({ url: tabSelectorUrl.toString(), active: true });
        console.log('[FlowCapture] Tab selector opened via content script');
        return { success: true, message: 'Tab selector opened' };
      } catch (e) {
        console.error('[FlowCapture] Failed to open tab selector via content:', e);
        return { success: false, error: 'Failed to open tab selector' };
      }
    
    default:
      return { error: 'Unknown message type' };
  }
}

async function handleExternalMessage(message, sender) {
  const { type, data } = message;
  await hydrationPromise;
  const origin = sender.origin || (sender.url ? new URL(sender.url).origin : '');

  // Only the trusted app origin may drive capture from a web page. This blocks
  // a malicious site (e.g. an attacker-registered *.up.railway.app subdomain)
  // from starting a session and exfiltrating the extension token.
  const senderTrusted = TRUSTED_API_ORIGINS.includes(origin);

  switch (type) {
    case 'START_CAPTURE_SESSION':
      if (!senderTrusted) {
        console.warn('[FlowCapture] Rejected START_CAPTURE_SESSION from untrusted origin:', origin);
        return { success: false, error: 'Untrusted origin' };
      }
      machine.state.apiBaseUrl = resolveApiBaseUrl(data?.apiBaseUrl || origin);
      machine.state.guideId = data?.guideId || null;
      machine.state.workspaceId = data?.workspaceId || null;
      
      if (!machine.state.guideId && machine.state.workspaceId && machine.state.apiBaseUrl) {
        try {
          machine.state.guideId = await createGuideOnServer();
        } catch (e) {
          console.error('[FlowCapture] Failed to create guide:', e);
        }
      }
      
      const returnTabId = sender.tab?.id;
      const selectorUrl = new URL(chrome.runtime.getURL('tab-selector/tab-selector.html'));
      if (machine.state.guideId) selectorUrl.searchParams.set('guideId', machine.state.guideId);
      if (machine.state.workspaceId) selectorUrl.searchParams.set('workspaceId', machine.state.workspaceId);
      if (machine.state.apiBaseUrl) selectorUrl.searchParams.set('apiBaseUrl', machine.state.apiBaseUrl);
      if (returnTabId) selectorUrl.searchParams.set('returnTabId', returnTabId);
      
      try {
        await chrome.tabs.create({ url: selectorUrl.toString(), active: true });
        console.log('[FlowCapture] Tab selector opened');
        return { success: true, message: 'Tab selector opened' };
      } catch (e) {
        console.error('[FlowCapture] Failed to open tab selector:', e);
        return { success: false, error: 'Failed to open tab selector' };
      }
    
    case 'STOP_CAPTURE_SESSION':
      // Same trust bar as START: an untrusted page must not be able to kill a
      // recording or read its contents.
      if (!senderTrusted) return { success: false, error: 'Untrusted origin' };
      return await stopCapture();

    case 'GET_CAPTURE_STATUS':
      if (!senderTrusted) return { success: false, error: 'Untrusted origin' };
      return machine.getState();

    case 'PING':
      if (!senderTrusted) {
        // Allow presence detection only — no session contents.
        return { pong: true, version: chrome.runtime.getManifest().version };
      }
      return {
        pong: true,
        version: chrome.runtime.getManifest().version,
        ...machine.getState()
      };
    
    default:
      return { error: 'Unknown external message' };
  }
}

async function startCapture(config = {}) {
  const hasPermission = await checkPermissions();
  if (!hasPermission) {
    return { success: false, error: 'Host permissions required' };
  }

  if (!machine.canTransition(machine.state.status, CaptureStates.CAPTURING) && 
      machine.state.status !== CaptureStates.IDLE) {
    return { success: false, error: 'Invalid state transition' };
  }

  machine.reset(true);
  machine.state.captureStartedAt = Date.now();
  // Generate a cryptographically random session nonce for secure completion verification
  machine.state.sessionNonce = crypto.randomUUID();
  machine.transition(CaptureStates.CAPTURING);

  syncManager.configure(machine.state.apiBaseUrl, machine.state.guideId);
  syncManager.setStatusCallback((stepOrder, status) => {
    const step = machine.state.steps.find(s => s.order === stepOrder);
    if (step) {
      step.syncStatus = status;
      machine.broadcastStateUpdate();
    }
  });
  syncManager.setAuthRequiredCallback(async () => {
    console.log('[FlowCapture] Auth expired, notifying all tabs');
    await broadcastToAllTabs('AUTH_REQUIRED');
  });
  syncManager.setAuthRestoredCallback(async () => {
    console.log('[FlowCapture] Auth restored, notifying all tabs');
    await broadcastToAllTabs('AUTH_RESTORED');
  });
  syncManager.clearAuthExpired();
  await syncManager.loadOfflineQueue();
  syncManager.startPeriodicSync();

  const targetTabId = config.tabId;
  let primaryTab;
  
  if (targetTabId) {
    try {
      primaryTab = await chrome.tabs.get(targetTabId);
    } catch (e) {
      console.log('[FlowCapture] Specified tab not found, using active tab');
    }
  }
  
  if (!primaryTab) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    primaryTab = activeTab;
  }
  
  if (primaryTab && primaryTab.id) {
    machine.state.activeTabId = primaryTab.id;
    
    const injectResult = await injectContentScripts(primaryTab.id);
    if (injectResult.success) {
      machine.addPendingTab(primaryTab.id, { url: primaryTab.url, title: primaryTab.title });
      console.log('[FlowCapture] Injected primary tab, waiting for READY_FOR_CAPTURE:', primaryTab.id, primaryTab.url);
    } else if (injectResult.skipped) {
      console.log('[FlowCapture] Primary tab skipped (restricted URL):', primaryTab.url);
    } else {
      console.warn('[FlowCapture] Primary tab injection failed, will retry via handshake:', injectResult.error);
      machine.addPendingTab(primaryTab.id, { url: primaryTab.url, title: primaryTab.title, injectionFailed: true });
    }
  }

  const injectedCount = 0; // Only inject the selected tab — not all tabs

  // Send capture started message to the requesting app tab with the session nonce
  if (machine.state.requestingAppTabId && machine.state.sessionNonce) {
    try {
      await chrome.tabs.sendMessage(machine.state.requestingAppTabId, {
        type: 'FLOWCAPTURE_CAPTURE_STARTED',
        guideId: machine.state.guideId,
        sessionNonce: machine.state.sessionNonce
      });
      console.log('[FlowCapture] Sent capture started with nonce to requesting tab');
    } catch (e) {
      console.log('[FlowCapture] Could not send capture started message:', e.message);
    }
  }

  return { 
    success: true, 
    guideId: machine.state.guideId,
    activeTabId: machine.state.activeTabId,
    capturedTabs: Array.from(machine.state.capturedTabs),
    injectedCount,
    sessionNonce: machine.state.sessionNonce
  };
}

async function stopCapture() {
  // Let tabs commit a still-being-typed input WHILE we're still CAPTURING —
  // the step must land before the snapshot below, or handleStepCaptured
  // rejects it ('Not capturing') and the last typed field is lost.
  if (machine.state.status === CaptureStates.CAPTURING || machine.state.status === CaptureStates.PAUSED) {
    const flushTargets = Array.from(machine.state.capturedTabs);
    await Promise.all(flushTargets.map((tabId) => Promise.race([
      chrome.tabs.sendMessage(tabId, { type: MessageTypes.FLUSH_PENDING_INPUT }).catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ])));
  }

  const steps = [...machine.state.steps];
  const guideId = machine.state.guideId;
  const apiBaseUrl = machine.state.apiBaseUrl;

  if (machine.canTransition(machine.state.status, CaptureStates.SYNCING)) {
    machine.transition(CaptureStates.SYNCING);
  }

  await broadcastToAllTabs(MessageTypes.STOP_CAPTURE);

  // OPEN THE EDITOR IMMEDIATELY (Product plan Phase 3): the user lands in the
  // guide while uploads run in the background queue; steps appear as they
  // save and the editor shows UPLOAD_PROGRESS broadcasts.
  const requestingAppTabId = machine.state.requestingAppTabId;
  let editorTabAlreadyThere = false;
  if (guideId && apiBaseUrl) {
    const editorUrl = `${apiBaseUrl}/guides/${guideId}/edit`;
    try {
      if (requestingAppTabId) {
        try {
          const requestingTab = await chrome.tabs.get(requestingAppTabId);
          editorTabAlreadyThere = (requestingTab.url || '').startsWith(editorUrl);
          if (editorTabAlreadyThere) {
            await chrome.tabs.update(requestingAppTabId, { active: true });
          } else {
            await chrome.tabs.update(requestingAppTabId, { url: editorUrl, active: true });
          }
          if (requestingTab.windowId) {
            await chrome.windows.update(requestingTab.windowId, { focused: true });
          }
          console.log('[FlowCapture] Opened editor in requesting tab:', requestingAppTabId);
        } catch (e) {
          console.log('[FlowCapture] Could not use requesting tab, opening new editor tab:', e.message);
          await chrome.tabs.create({ url: editorUrl, active: true });
        }
      } else {
        await chrome.tabs.create({ url: editorUrl, active: true });
        console.log('[FlowCapture] Opened new editor tab:', editorUrl);
      }
    } catch (e) {
      console.error('[FlowCapture] Failed to open editor:', e);
    }
  }

  // BATCH UPLOAD via the durable SyncManager queue: screenshots + steps are
  // enqueued and processed with retry/backoff. Failures are persisted to the
  // offline queue (surviving service-worker restarts) instead of being lost.
  let saved = 0;
  let failed = 0;
  if (steps.length > 0 && apiBaseUrl && guideId) {
    console.log(`[FlowCapture] Queuing ${steps.length} steps for upload...`);
    syncManager.configure(apiBaseUrl, guideId);

    // Track per-step outcomes and broadcast progress to the editor
    syncManager.setStatusCallback((stepOrder, status) => {
      const step = machine.state.steps.find(s => s.order === stepOrder);
      if (step) step.syncStatus = status;
      if (status === SyncStatus.SAVED) saved++;
      else if (status === SyncStatus.FAILED) failed++;
      machine.ports.forEach(port => {
        try {
          port.postMessage({ type: 'UPLOAD_PROGRESS', data: { uploaded: saved, failed, total: steps.length } });
        } catch {}
      });
    });

    for (const step of steps) {
      await syncManager.enqueueStep(step);
    }

    const result = await syncManager.flush();
    // Anything still pending (offline / auth-paused) will retry via periodic sync
    const pending = result.pending;
    console.log(`[FlowCapture] Upload finished: ${saved} saved, ${failed} failed, ${pending} pending retry`);

    if (pending > 0 || failed > 0) {
      // Keep the queue alive so pending items keep retrying in the background
      syncManager.startPeriodicSync();
      await broadcastToAllTabs('UPLOAD_INCOMPLETE');
    } else {
      syncManager.stopPeriodicSync();
    }
  } else {
    syncManager.stopPeriodicSync();
  }

  // Clear local pending steps (the SW's own recovery cache); the SyncManager's
  // offline queue independently persists any not-yet-saved steps.
  await clearPendingSteps();
  machine.transition(CaptureStates.IDLE);

  // Uploads done: tell the (already-open) editor so the SPA refreshes its
  // step list. Only meaningful when the tab was already on the editor — a
  // freshly navigated tab loads the finished steps anyway.
  if (editorTabAlreadyThere && requestingAppTabId) {
    try {
      await chrome.tabs.sendMessage(requestingAppTabId, {
        type: 'FLOWCAPTURE_CAPTURE_COMPLETE',
        guideId,
        stepCount: steps.length,
        sessionNonce: machine.state.sessionNonce
      });
    } catch (e) {
      console.log('[FlowCapture] Completion notify skipped:', e.message);
    }
  }


  const result = {
    success: true,
    stepCount: steps.length,
    guideId,
    steps: steps.map((s, i) => ({
      stepNumber: i + 1,
      action: s.actionType,
      selector: s.selector,
      url: s.url,
      screenshot: s.screenshotUrl,
      timestamp: s.timestamp
    }))
  };

  // Fully reset in-memory session state now that the capture is complete
  // (storage was already cleared above). A subsequent capture starts fresh.
  machine.reset(false);

  return result;
}

// Deduplication: track recently processed clientStepIds to reject duplicates
// (multiple code paths can both deliver the same step within milliseconds)
const _recentStepIds = new Map(); // clientStepId -> timestamp
const _STEP_DEDUP_TTL_MS = 5000;

function _isRecentDuplicate(clientStepId) {
  if (!clientStepId) return false;
  const now = Date.now();
  // Evict expired entries
  for (const [id, ts] of _recentStepIds) {
    if (now - ts > _STEP_DEDUP_TTL_MS) _recentStepIds.delete(id);
  }
  if (_recentStepIds.has(clientStepId)) return true;
  _recentStepIds.set(clientStepId, now);
  return false;
}

async function handleStepCaptured(stepData, tabId) {
  if (machine.state.status !== CaptureStates.CAPTURING) {
    return { success: false, error: 'Not capturing' };
  }

  // Reject duplicate deliveries of the same step
  if (_isRecentDuplicate(stepData?.clientStepId)) {
    console.log('[FlowCapture] Duplicate step rejected:', stepData?.clientStepId);
    return { success: true, duplicate: true, stepCount: machine.state.steps.length };
  }

  let screenshotUrl = null;
  const targetTabId = tabId || machine.state.activeTabId;

  // RECORDING SCOPE: reject steps from tabs that aren't part of this recording.
  // A content script may still be alive in a tab from an earlier session or an
  // app page — its events must never leak into the guide.
  if (
    targetTabId &&
    !machine.state.capturedTabs.has(targetTabId) &&
    !machine.state.pendingTabs.has(targetTabId)
  ) {
    console.log('[FlowCapture] Step rejected — tab not in recording scope:', targetTabId);
    return { success: false, error: 'Tab not in recording scope' };
  }

  let tabContext = machine.tabContexts.get(targetTabId);
  if (!tabContext && targetTabId) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      tabContext = { url: tab.url, title: tab.title };
    } catch (e) {
      tabContext = { url: stepData.url || '', title: '' };
    }
  }
  
  // LOCAL-FIRST: capture screenshot now, store in memory. No uploads during capture.
  let localScreenshotDataUrl = stepData.screenshotDataUrl || null;
  if (!localScreenshotDataUrl && targetTabId) {
    try {
      const screenshot = await captureScreenshot(targetTabId);
      localScreenshotDataUrl = screenshot.dataUrl || null;
    } catch (e) {
      console.warn('[FlowCapture] Screenshot capture skipped:', e.message);
    }
  }

  // FULL-FRAME CAPTURE (Product plan Phase 1): keep the entire viewport
  // screenshot at native device pixels. Nothing is cropped and nothing is
  // burned into the pixels — the click position, element rect, viewport and
  // scroll offsets travel in elementMetadata, and the viewer draws the
  // highlight/zoom at render time where it stays sharp and editable.

  machine.incrementTabStepCount(targetTabId);

  const step = machine.addStep({
    clientStepId: stepData.clientStepId,
    actionType: stepData.action || stepData.actionType || 'click',
    selector: stepData.selector,
    tabId: targetTabId,
    tabUrl: tabContext?.url || stepData.url,
    tabTitle: tabContext?.title || '',
    url: stepData.url,
    screenshotUrl: null,           // will be set during batch upload at stop
    screenshotDataUrl: localScreenshotDataUrl,
    elementMetadata: stepData.elementMetadata || {},
    timestamp: stepData.timestamp || Date.now(),
    title: stepData.title || `Step ${machine.state.stepCounter}`,
    description: stepData.description || ''
  });

  console.log('[FlowCapture] Step stored locally:', step.order, step.selector);

  // Persist all steps to chrome.storage so they survive service worker termination
  await savePendingSteps(machine.state.steps.map(s => ({
    ...s,
    screenshotDataUrl: s.screenshotDataUrl // keep data URLs in storage
  })));

  await broadcastToAllTabs('STEP_ADDED', { ...step, screenshotDataUrl: null });

  machine.broadcastStateUpdate();

  return { success: true, stepCount: machine.state.steps.length, step };
}

async function handleReadyForCapture(data, tabId) {
  if (machine.state.status !== CaptureStates.CAPTURING) {
    return { success: true, message: 'Not capturing' };
  }
  
  const isAlreadyCaptured = machine.state.capturedTabs.has(tabId);
  
  if (isAlreadyCaptured) {
    console.log('[FlowCapture] Tab already captured, sending START_CAPTURE for reload:', tabId);
    await sendToTab(tabId, MessageTypes.START_CAPTURE);
    return { success: true, message: 'Reactivated' };
  }
  
  const wasPending = machine.state.pendingTabs.has(tabId);
  
  if (!wasPending) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
        machine.addPendingTab(tabId, { url: tab.url, title: tab.title });
        console.log('[FlowCapture] New tab ready, adding to pending then promoting:', tabId);
      } else {
        return { success: true, message: 'Invalid tab URL' };
      }
    } catch (e) {
      console.log('[FlowCapture] Tab ready but could not get info:', e.message);
      return { success: false, error: e.message };
    }
  }
  
  machine.promotePendingTab(tabId);
  console.log('[FlowCapture] Tab promoted, sending START_CAPTURE:', tabId);
  await sendToTab(tabId, MessageTypes.START_CAPTURE);
  
  return { success: true };
}

function handleStepUpdated(data) {
  if (!data || !data.order) {
    return { success: false, error: 'Missing step order' };
  }

  const step = machine.state.steps.find(s => s.order === data.order);
  if (!step) {
    return { success: false, error: 'Step not found' };
  }

  if (data.title !== undefined) {
    step.title = data.title;
  }
  if (data.description !== undefined) {
    step.description = data.description;
  }

  console.log('[FlowCapture] Step updated:', step.order, step.title);

  machine.broadcastStateUpdate();

  return { success: true, step };
}

function handleUpdateStepMetadata(stepIndex, field, value, clientStepId) {
  if (!field) {
    return { success: false, error: 'Missing field' };
  }

  if (!clientStepId && stepIndex === undefined) {
    return { success: false, error: 'Missing step identifier' };
  }

  let step = null;
  
  if (clientStepId) {
    step = machine.state.steps.find(s => s.clientStepId === clientStepId);
  }
  
  if (!step && stepIndex !== undefined && stepIndex !== null) {
    step = machine.state.steps.find(s => s.order === stepIndex);
  }
  
  if (!step) {
    console.log('[FlowCapture] Step not found for metadata update:', { clientStepId, stepIndex, stepsCount: machine.state.steps.length });
    return { success: false, error: 'Step not found' };
  }

  if (field === 'title') {
    step.title = value || '';
  } else if (field === 'description') {
    step.description = value || '';
  }

  console.log('[FlowCapture] Step metadata updated:', step.order, field, value?.substring?.(0, 50) || value);

  machine.broadcastStateUpdate();

  return { success: true, step };
}

const SCREENSHOT_CONFIG = {
  format: 'png',
  quality: 92,
  maxRetries: 3,
  retryDelayMs: 100,
  timeout: 5000
};

// Chrome throttles captureVisibleTab to ~2 calls/sec per window
// (MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND). Serialize all captures through a
// promise chain that also enforces a minimum spacing so rapid clicks never drop
// a screenshot to a quota error.
const MIN_CAPTURE_INTERVAL_MS = 600;
let _captureChain = Promise.resolve();
let _lastCaptureAt = 0;
function gatedCapture(fn) {
  const run = _captureChain.then(async () => {
    const since = Date.now() - _lastCaptureAt;
    if (since < MIN_CAPTURE_INTERVAL_MS) {
      await sleep(MIN_CAPTURE_INTERVAL_MS - since);
    }
    _lastCaptureAt = Date.now();
    return fn();
  });
  // Keep the chain alive even if this capture rejects
  _captureChain = run.catch(() => {});
  return run;
}

async function captureScreenshot(tabId) {
  const targetTabId = tabId || machine.state.activeTabId;
  const captureTimestamp = Date.now();

  let windowId = null;
  if (targetTabId) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      windowId = tab.windowId;
      // captureVisibleTab captures the ACTIVE tab of the window. Screenshots are
      // click-triggered so the target tab is normally active; if it isn't (a
      // stale/queued capture), skip rather than capture the wrong page. We don't
      // force-activate — that would yank the user's focus.
      if (tab.active === false) {
        return {
          error: 'Target tab is not active; skipping screenshot to avoid capturing the wrong page',
          errorType: 'permanent',
          capturedAt: captureTimestamp,
          tabId: targetTabId,
        };
      }
    } catch (e) {
      console.log('[FlowCapture] Could not get tab window:', e.message);
    }
  }

  let lastError = null;

  for (let attempt = 1; attempt <= SCREENSHOT_CONFIG.maxRetries; attempt++) {
    try {
      const dataUrl = await gatedCapture(() => captureWithTimeout(windowId, SCREENSHOT_CONFIG.timeout));

      return {
        dataUrl,
        capturedAt: captureTimestamp,
        tabId: targetTabId,
        attempt
      };
    } catch (e) {
      lastError = e;
      const errorType = classifyScreenshotError(e);
      
      console.log(`[FlowCapture] Screenshot attempt ${attempt} failed:`, errorType, e.message);
      
      if (errorType === 'permanent') {
        break;
      }
      
      if (attempt < SCREENSHOT_CONFIG.maxRetries) {
        const delay = SCREENSHOT_CONFIG.retryDelayMs * Math.pow(2, attempt - 1);
        await sleep(delay);
      }
    }
  }

  return { 
    error: lastError?.message || 'Screenshot capture failed',
    errorType: classifyScreenshotError(lastError),
    capturedAt: captureTimestamp,
    tabId: targetTabId
  };
}

async function captureWithTimeout(windowId, timeoutMs) {
  return new Promise(async (resolve, reject) => {
    const timeoutId = setTimeout(() => {
      reject(new Error('Screenshot capture timed out'));
    }, timeoutMs);

    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { 
        format: SCREENSHOT_CONFIG.format,
        quality: SCREENSHOT_CONFIG.quality
      });
      clearTimeout(timeoutId);
      resolve(dataUrl);
    } catch (e) {
      clearTimeout(timeoutId);
      reject(e);
    }
  });
}

function classifyScreenshotError(error) {
  if (!error) return 'unknown';
  
  const message = error.message?.toLowerCase() || '';
  
  if (message.includes('cannot access') || message.includes('chrome://') || message.includes('chrome-extension://')) {
    return 'permanent';
  }
  
  if (message.includes('no current browser') || message.includes('window not found')) {
    return 'permanent';
  }
  
  if (message.includes('tab') && message.includes('not found')) {
    return 'permanent';
  }
  
  if (message.includes('not ready') || message.includes('loading')) {
    return 'transient';
  }
  
  if (message.includes('minimized') || message.includes('occluded')) {
    return 'transient';
  }

  if (message.includes('timeout')) {
    return 'transient';
  }

  // captureVisibleTab rate-limit / transient tab-busy states — retry with backoff
  if (
    message.includes('max_capture') ||
    message.includes('quota') ||
    message.includes('exceeded') ||
    message.includes('cannot be edited') ||
    message.includes('user may be dragging') ||
    message.includes('detached')
  ) {
    return 'transient';
  }

  return 'unknown';
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function createGuideOnServer() {
  const response = await fetch(`${machine.state.apiBaseUrl}/api/workspaces/${machine.state.workspaceId}/guides`,
    syncManager.buildFetchOptions({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Untitled Flow', description: '' })
    })
  );

  if (!response.ok) {
    throw new Error('Failed to create guide');
  }

  const guide = await response.json();
  return guide.id;
}

// Manual "sync now" trigger (SYNC_STEPS message). Routes not-yet-saved steps
// through the same durable SyncManager queue as the stop-time batch upload.
async function syncStepsToServer() {
  if (!machine.state.apiBaseUrl || !machine.state.guideId) {
    return { success: false };
  }

  syncManager.configure(machine.state.apiBaseUrl, machine.state.guideId);
  const pendingSteps = machine.state.steps.filter(
    s => s.syncStatus === 'pending' || s.syncStatus === 'failed' || !s.syncStatus
  );

  for (const step of pendingSteps) {
    await syncManager.enqueueStep(step);
  }

  const result = await syncManager.flush();
  return { success: true, stepCount: machine.state.steps.length, ...result };
}

// cropScreenshotToElement was deleted here (Product plan Phase 1): cropping at
// capture time destroyed the full frame and burned a red ring into the pixels.
// The full screenshot is uploaded as taken; highlights are drawn at view time.

function dataUrlToBlob(dataUrl) {
  const parts = dataUrl.split(',');
  const mime = parts[0].match(/:(.*?);/)[1];
  const binary = atob(parts[1]);
  const array = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    array[i] = binary.charCodeAt(i);
  }
  return new Blob([array], { type: mime });
}

async function checkPermissions() {
  try {
    // Check if we have the optional <all_urls> permission
    const hasAllUrls = await chrome.permissions.contains({ origins: ['<all_urls>'] });
    console.log('[FlowCapture] Permission check - hasAllUrls:', hasAllUrls);
    return hasAllUrls;
  } catch (e) {
    console.error('[FlowCapture] Permission check error:', e);
    return false;
  }
}

async function injectContentScripts(tabId, options = {}) {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelay = options.baseDelay ?? 500;
  
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://')) {
        console.log('[FlowCapture] Skipping injection for:', tab.url);
        return { success: false, error: 'Restricted URL', skipped: true };
      }
      
      if (tab.url.includes('chrome.google.com/webstore')) {
        console.log('[FlowCapture] Cannot inject into Chrome Web Store');
        return { success: false, error: 'Chrome Web Store not supported', skipped: true };
      }

      // Inject all four in a single call — Chrome executes them in order,
      // it's one round-trip instead of four, and the content scripts each
      // guard against double-execution (window.__flowCapture* flags) so this
      // is safe even when the manifest content_scripts already injected them.
      await chrome.scripting.executeScript({
        target: { tabId },
        files: [
          'content/capture-agent.js',
          'content/screenshot-agent.js',
          'content/tab-bridge.js',
          'content/side-panel.js'
        ]
      });

      console.log('[FlowCapture] Scripts injected into tab:', tabId, '(attempt', attempt, ')');
      
      broadcastInjectionStatus(tabId, 'success');
      return { success: true };
    } catch (e) {
      console.log(`[FlowCapture] Injection attempt ${attempt}/${maxRetries} failed:`, e.message);
      
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt - 1);
        console.log(`[FlowCapture] Retrying in ${delay}ms...`);
        broadcastInjectionStatus(tabId, 'retrying', { attempt, maxRetries, error: e.message });
        await new Promise(r => setTimeout(r, delay));
      } else {
        console.error('[FlowCapture] All injection attempts failed for tab:', tabId);
        broadcastInjectionStatus(tabId, 'error', { error: e.message });
        return { success: false, error: e.message };
      }
    }
  }
  
  return { success: false, error: 'Max retries exceeded' };
}

function broadcastInjectionStatus(tabId, status, details = {}) {
  const message = {
    type: 'INJECTION_STATUS',
    data: { tabId, status, ...details, timestamp: Date.now() }
  };
  
  machine.ports.forEach((port) => {
    try {
      port.postMessage(message);
    } catch (e) {}
  });
  
  try {
    chrome.tabs.sendMessage(tabId, message).catch(() => {});
  } catch (e) {}
}

async function injectIntoAllTabs() {
  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const validTabs = tabs.filter(t => 
      t.url && 
      !t.url.startsWith('chrome://') && 
      !t.url.startsWith('chrome-extension://') &&
      !machine.state.capturedTabs.has(t.id) &&
      !machine.state.pendingTabs.has(t.id)
    );
    
    const results = await Promise.allSettled(
      validTabs.map(async (tab) => {
        const result = await injectContentScripts(tab.id);
        if (result.success) {
          machine.addPendingTab(tab.id, { url: tab.url, title: tab.title });
        }
        return { tabId: tab.id, success: result.success, error: result.error };
      })
    );
    
    const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length;
    console.log(`[FlowCapture] Pre-injected scripts into ${successCount}/${validTabs.length} tabs`);
    return successCount;
  } catch (e) {
    console.error('[FlowCapture] Failed to inject into all tabs:', e);
    return 0;
  }
}

async function sendToTab(tabId, type, data = {}) {
  try {
    return await chrome.tabs.sendMessage(tabId, { type, data });
  } catch {
    return null;
  }
}

async function broadcastToAllTabs(type, data = {}) {
  let tabs;
  try {
    tabs = await chrome.tabs.query({});
  } catch (e) {
    console.warn('[FlowCapture] tabs.query failed:', e?.message);
    return;
  }
  for (const tab of tabs) {
    if (!tab.id || tab.url?.startsWith('chrome://') || tab.url?.startsWith('chrome-extension://')) continue;
    // STATE_UPDATE carries the receiving tab's own id so each content script
    // can tell whether IT is in the recording scope (content scripts don't
    // know their tab id otherwise).
    const payload = type === MessageTypes.STATE_UPDATE ? { ...data, forTabId: tab.id } : data;
    sendToTab(tab.id, type, payload); // sendToTab swallows per-tab errors
  }
}

console.log('[FlowCapture] Background service worker ready (v2)');

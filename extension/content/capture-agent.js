/**
 * FlowCapture Capture Agent
 * Handles DOM event capture, element serialization, and overlay coordination
 */

(function() {
  if (window.__flowCaptureCaptureAgent) return;
  window.__flowCaptureCaptureAgent = true;

  // Set DOM marker for extension detection by the web app
  try {
    document.documentElement.dataset.flowcaptureExtension = chrome.runtime.getManifest().version || 'true';
  } catch (e) {
    // Silently fail if chrome.runtime is not available
  }

  const MessageTypes = {
    START_CAPTURE: 'START_CAPTURE',
    STOP_CAPTURE: 'STOP_CAPTURE',
    PAUSE_CAPTURE: 'PAUSE_CAPTURE',
    RESUME_CAPTURE: 'RESUME_CAPTURE',
    STEP_CAPTURED: 'STEP_CAPTURED',
    SCREENSHOT_REQUEST: 'SCREENSHOT_REQUEST',
    PREPARE_SCREENSHOT: 'PREPARE_SCREENSHOT',
    READY_FOR_CAPTURE: 'READY_FOR_CAPTURE',
    GET_STATE: 'GET_STATE',
    STATE_UPDATE: 'STATE_UPDATE',
    SET_SESSION: 'SET_SESSION',
    CLEAR_SESSION: 'CLEAR_SESSION',
    CHECK_PERMISSIONS: 'CHECK_PERMISSIONS',
    REQUEST_PERMISSIONS: 'REQUEST_PERMISSIONS',
    NAVIGATION: 'NAVIGATION',
    PING: 'PING'
  };

  const PortNames = {
    CAPTURE_AGENT: 'flowcapture-capture-agent'
  };

  const OVERLAY_ID = 'flowcapture-overlay';
  const DEBOUNCE_MS = 300;
  const SCROLL_DEBOUNCE_MS = 1500;
  const DOM_CHANGE_WINDOW_MS = 600; // time after a click to watch for DOM changes

  let isCapturing = false;
  let isPaused = false;
  let lastElement = null;
  let lastCaptureTime = 0;
  let lastScrollCapture = 0;
  let port = null;
  let pendingDomChangeTimeout = null;
  let mutationObserver = null;
  let lastClickedElement = null;

  // Exact-origin allowlist only. Suffix matching on shared hosting
  // (*.up.railway.app, *.replit.*) let any attacker-registered subdomain drive
  // capture and exfiltrate the session/extension token — so it was removed.
  const TRUSTED_EXACT_ORIGINS = [
    'https://flow-capture.opynn.com',
    'http://localhost:5000',
    'http://127.0.0.1:5000',
    'http://0.0.0.0:5000'
  ];

  function isOriginTrusted(origin) {
    if (!origin || typeof origin !== 'string') return false;
    return TRUSTED_EXACT_ORIGINS.includes(origin);
  }

  function connectPort() {
    try {
      port = chrome.runtime.connect({ name: PortNames.CAPTURE_AGENT });
      
      port.onMessage.addListener((message) => {
        handleBackgroundMessage(message);
      });
      
      port.onDisconnect.addListener(() => {
        port = null;
        setTimeout(connectPort, 1000);
      });
      
      // Send READY_FOR_CAPTURE immediately after port connects
      // This tells the service worker to promote this tab from pending to captured
      console.log('[FlowCapture] Port connected, sending READY_FOR_CAPTURE');
      sendToBackground({ type: MessageTypes.READY_FOR_CAPTURE, data: { ready: true } });
    } catch (e) {
      console.log('[FlowCapture] Port connection failed, retrying...');
      setTimeout(connectPort, 1000);
    }
  }

  // Resilient send: prefer the persistent port, but if it's missing or
  // disconnected (the MV3 service worker was terminated), fall back to
  // chrome.runtime.sendMessage — which wakes the worker — so a step is never
  // lost. Never throws.
  function sendToBackground(message) {
    // Give the in-page widget the local step (incl. the screenshot data URL it
    // downscales for its tray thumbnail) — same isolated world, no messaging.
    if (message?.type === MessageTypes.STEP_CAPTURED && message.data) {
      try { window.__fcWidget?.onStepCaptured(message.data); } catch (_) {}
    }
    if (port) {
      try {
        port.postMessage(message);
        return;
      } catch (e) {
        // Port is disconnected (SW likely terminated). Drop the stale ref and
        // fall through to sendMessage; onDisconnect will trigger a reconnect.
        port = null;
      }
    }
    try {
      const maybePromise = chrome.runtime.sendMessage(message);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch (e) {
      // Extension context invalidated (e.g. extension reloaded) — unrecoverable.
    }
  }

  // Callback-style sendMessage that always reads chrome.runtime.lastError so it
  // never logs "Unchecked runtime.lastError" when the service worker is briefly
  // unavailable (e.g. mid-restart). The callback receives the response or null.
  function safeSendMessage(message, cb) {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        void chrome.runtime.lastError; // acknowledge to suppress the warning
        if (cb) cb(response);
      });
    } catch (e) {
      if (cb) cb(null);
    }
  }

  // Request a screenshot from the service worker, resolving null (never
  // rejecting) on timeout or error so a dead/slow SW can't hang the capture or
  // lose the step — the step is simply saved without a screenshot.
  function requestScreenshotWithTimeout(timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => done(null), timeoutMs);
      try {
        const p = chrome.runtime.sendMessage({ type: MessageTypes.SCREENSHOT_REQUEST });
        if (p && typeof p.then === 'function') {
          p.then((resp) => done(resp)).catch(() => done(null));
        } else {
          done(null);
        }
      } catch (e) {
        done(null);
      }
    });
  }

  function handleBackgroundMessage(message) {
    switch (message.type) {
      case MessageTypes.STATE_UPDATE:
        if (message.data) {
          const wasCapturing = isCapturing;

          // RECORDING SCOPE: this agent runs in every tab, but only tabs that
          // are part of the recording may capture. forTabId is this tab's own
          // id, stamped by the background when broadcasting.
          let nowCapturing = !!message.data.isCapturing;
          if (nowCapturing && typeof message.data.forTabId === 'number') {
            const inScope =
              (message.data.capturedTabs || []).includes(message.data.forTabId) ||
              (message.data.pendingTabs || []).includes(message.data.forTabId);
            nowCapturing = inScope;
          }

          isCapturing = nowCapturing;
          isPaused = message.data.isPaused;

          if (!wasCapturing && isCapturing) {
            startCapture();
          } else if (wasCapturing && !isCapturing) {
            stopCapture();
          }
        }
        break;
      case MessageTypes.START_CAPTURE:
        startCapture();
        break;
      case MessageTypes.STOP_CAPTURE:
        stopCapture();
        break;
      case MessageTypes.PAUSE_CAPTURE:
        isPaused = true;
        break;
      case MessageTypes.RESUME_CAPTURE:
        isPaused = false;
        break;
      case MessageTypes.PREPARE_SCREENSHOT:
        prepareForScreenshot(message.data);
        break;
    }
  }

  function setupWebAppListener() {
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      if (!isOriginTrusted(event.origin)) {
        return;
      }
      
      switch (event.data?.type) {
        case 'FLOWCAPTURE_CHECK_EXTENSION':
          window.postMessage({
            type: 'FLOWCAPTURE_EXTENSION_PRESENT',
            version: chrome.runtime.getManifest().version,
            extensionId: chrome.runtime.id
          }, event.origin);
          break;
          
        case 'FLOWCAPTURE_CHECK_PERMISSIONS':
          safeSendMessage({ type: MessageTypes.CHECK_PERMISSIONS }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_PERMISSIONS_STATUS',
              hasPermission: response?.hasPermission || false
            }, event.origin);
          });
          break;
          
        case 'FLOWCAPTURE_REQUEST_PERMISSIONS':
          safeSendMessage({ type: MessageTypes.REQUEST_PERMISSIONS }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_PERMISSIONS_RESULT',
              granted: response?.granted || false
            }, event.origin);
          });
          break;
          
        case 'FLOWCAPTURE_START_CAPTURE':
          safeSendMessage({
            type: MessageTypes.START_CAPTURE,
            data: event.data.data || {}
          }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_CAPTURE_STARTED',
              success: response?.success || false
            }, event.origin);
          });
          break;
          
        case 'FLOWCAPTURE_STOP_CAPTURE':
          safeSendMessage({ type: MessageTypes.STOP_CAPTURE }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_SESSION_ENDED',
              success: response?.success || false,
              stepCount: response?.stepCount || 0
            }, event.origin);
          });
          break;
          
        case 'FLOWCAPTURE_GET_STATUS':
        case 'FLOWCAPTURE_GET_STATE':
          safeSendMessage({ type: MessageTypes.GET_STATE }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_STATUS',
              isCapturing: response?.isCapturing || false,
              isPaused: response?.isPaused || false,
              stepCount: response?.stepCount || 0,
              guideId: response?.guideId || null
            }, event.origin);
          });
          break;

        case 'FLOWCAPTURE_PAUSE_CAPTURE':
          safeSendMessage({ type: MessageTypes.PAUSE_CAPTURE }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_PAUSE_RESULT',
              success: response?.success || false
            }, event.origin);
          });
          break;

        case 'FLOWCAPTURE_RESUME_CAPTURE':
          safeSendMessage({ type: MessageTypes.RESUME_CAPTURE }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_RESUME_RESULT',
              success: response?.success || false
            }, event.origin);
          });
          break;
          
        case 'FLOWCAPTURE_SET_SESSION':
          safeSendMessage({
            type: MessageTypes.SET_SESSION,
            session: event.data.session
          }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_SESSION_SET',
              success: response?.success || false,
              error: response?.error
            }, event.origin);
          });
          break;
        
        case 'FLOWCAPTURE_START_CAPTURE_SESSION':
          // This triggers opening the tab selector and starts the capture session flow
          // Uses external messaging to the background service worker
          const sessionData = event.data.session || {};
          safeSendMessage({
            type: 'START_CAPTURE_SESSION_VIA_CONTENT',
            data: {
              guideId: sessionData.guideId,
              workspaceId: sessionData.workspaceId,
              apiBaseUrl: window.location.origin,
              token: sessionData.token,
              expiresAt: sessionData.expiresAt,
              returnTabId: 'current' // Will be resolved by service worker
            }
          }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_CAPTURE_SESSION_STARTED',
              success: response?.success || false,
              error: response?.error,
              message: response?.message
            }, event.origin);
          });
          break;
          
        case 'FLOWCAPTURE_CLEAR_SESSION':
          safeSendMessage({ type: MessageTypes.CLEAR_SESSION }, (response) => {
            window.postMessage({
              type: 'FLOWCAPTURE_SESSION_CLEARED',
              success: response?.success || false
            }, event.origin);
          });
          break;
      }
    });
  }

  function generateSelector(element) {
    if (!element || element === document.body || element === document.documentElement) {
      return null;
    }

    if (element.id && isValidCssIdentifier(element.id)) {
      return `#${CSS.escape(element.id)}`;
    }

    const dataTestId = element.getAttribute('data-testid');
    if (dataTestId) {
      return `[data-testid="${escapeAttrValue(dataTestId)}"]`;
    }

    const dataId = element.getAttribute('data-id');
    if (dataId) {
      return `[data-id="${escapeAttrValue(dataId)}"]`;
    }

    const ariaLabel = element.getAttribute('aria-label');
    if (ariaLabel && ariaLabel.length <= 50) {
      return `[aria-label="${escapeAttrValue(ariaLabel)}"]`;
    }

    const name = element.getAttribute('name');
    if (name && element.tagName.match(/^(INPUT|SELECT|TEXTAREA|BUTTON)$/)) {
      return `${element.tagName.toLowerCase()}[name="${escapeAttrValue(name)}"]`;
    }

    const title = element.getAttribute('title');
    if (title && title.length <= 50) {
      return `[title="${escapeAttrValue(title)}"]`;
    }

    const role = element.getAttribute('role');
    if (role) {
      const allWithRole = document.querySelectorAll(`[role="${role}"]`);
      if (allWithRole.length === 1) {
        return `[role="${role}"]`;
      }
      
      const parent = element.parentElement;
      if (parent) {
        const siblingsWithRole = Array.from(parent.children).filter(
          el => el.getAttribute('role') === role
        );
        if (siblingsWithRole.length === 1) {
          const parentSelector = generateParentSelector(parent);
          if (parentSelector) {
            return `${parentSelector} > [role="${role}"]`;
          }
        }
      }
    }

    return generatePathSelector(element);
  }

  function generateParentSelector(parent) {
    if (!parent || parent === document.body) return null;
    
    if (parent.id && isValidCssIdentifier(parent.id)) {
      return `#${CSS.escape(parent.id)}`;
    }
    
    const dataTestId = parent.getAttribute('data-testid');
    if (dataTestId) {
      return `[data-testid="${escapeAttrValue(dataTestId)}"]`;
    }
    
    return null;
  }

  function generatePathSelector(element) {
    const path = [];
    let current = element;
    
    while (current && current !== document.body && path.length < 5) {
      let selector = current.tagName.toLowerCase();
      
      if (current.id && isValidCssIdentifier(current.id)) {
        path.unshift(`#${CSS.escape(current.id)}`);
        break;
      }
      
      if (current.className && typeof current.className === 'string') {
        const classes = current.className.trim().split(/\s+/)
          .filter(c => c && !c.startsWith('flowcapture') && !c.startsWith('_') && isValidCssIdentifier(c))
          .slice(0, 2);
        if (classes.length) {
          selector += '.' + classes.map(c => CSS.escape(c)).join('.');
        }
      }
      
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(el => el.tagName === current.tagName);
        if (siblings.length > 1) {
          const index = siblings.indexOf(current) + 1;
          selector += `:nth-of-type(${index})`;
        }
      }
      
      path.unshift(selector);
      current = parent;
    }
    
    return path.join(' > ');
  }

  function isValidCssIdentifier(str) {
    if (!str || typeof str !== 'string') return false;
    return /^[a-zA-Z][\w-]*$/.test(str) && !str.match(/^\d/);
  }

  function escapeAttrValue(str) {
    if (!str) return '';
    return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function getElementMetadata(element) {
    const rect = element.getBoundingClientRect();
    const innerText = getVisibleText(element);
    const fullText = (element.textContent || '').trim().slice(0, 200);

    // Find the nearest form and its context
    const form = element.closest('form');
    const formName = form
      ? (form.getAttribute('aria-label') || form.getAttribute('name') || form.id || null)
      : null;

    // Find the nearest landmark/section for page context
    const landmark = element.closest('main, nav, header, footer, section, article, aside, [role="main"], [role="navigation"], [role="dialog"], [role="alertdialog"]');
    const landmarkTag = landmark ? landmark.tagName.toLowerCase() : null;
    const landmarkRole = landmark ? (landmark.getAttribute('role') || landmarkTag) : null;
    const landmarkLabel = landmark
      ? (landmark.getAttribute('aria-label')
          || (landmark.getAttribute('aria-labelledby')
            ? document.getElementById(landmark.getAttribute('aria-labelledby'))?.textContent?.trim()
            : null)
          || null)
      : null;

    // Find nearest heading for section context (h1-h6 before this element)
    let nearestHeading = null;
    try {
      const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'));
      // Find last heading that appears before element in DOM order
      for (let i = headings.length - 1; i >= 0; i--) {
        const h = headings[i];
        if (h.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) {
          nearestHeading = h.textContent?.trim().slice(0, 80) || null;
          break;
        }
      }
    } catch (_) {}

    // Find associated label (for inputs)
    let associatedLabel = null;
    if (element.id) {
      const labelEl = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      if (labelEl) associatedLabel = labelEl.textContent?.trim().slice(0, 80) || null;
    }
    if (!associatedLabel) {
      const parentLabel = element.closest('label');
      if (parentLabel) {
        associatedLabel = parentLabel.textContent?.trim().slice(0, 80) || null;
      }
    }

    // Capture aria-describedby text
    let ariaDescription = null;
    const describedBy = element.getAttribute('aria-describedby');
    if (describedBy) {
      const descEl = document.getElementById(describedBy);
      if (descEl) ariaDescription = descEl.textContent?.trim().slice(0, 100) || null;
    }

    // Capture selected option text for SELECT elements
    let selectedOptionText = null;
    if (element.tagName === 'SELECT' && element.selectedIndex >= 0) {
      selectedOptionText = element.options[element.selectedIndex]?.text?.trim() || null;
    }

    // Capture parent context text (one level up, useful for icon buttons)
    let parentText = null;
    if (!innerText && element.parentElement) {
      parentText = getVisibleText(element.parentElement)?.slice(0, 100) || null;
    }

    return {
      tagName: element.tagName.toLowerCase(),
      id: element.id || null,
      classList: Array.from(element.classList || []),
      innerText,
      textContent: fullText,
      placeholder: element.getAttribute('placeholder'),
      name: element.getAttribute('name'),
      type: element.getAttribute('type'),
      href: element.getAttribute('href'),
      ariaLabel: element.getAttribute('aria-label'),
      ariaDescription,
      role: element.getAttribute('role'),
      title: element.getAttribute('title'),
      alt: element.getAttribute('alt'),
      // Never capture the typed value of password/sensitive fields (they were
      // masked in the screenshot but the raw value still leaked via metadata).
      value: element.tagName === 'INPUT' && !isSensitiveField(element) ? (element.value || null) : null,
      dataTestId: element.getAttribute('data-testid'),
      isButton: element.tagName === 'BUTTON' || element.getAttribute('role') === 'button',
      isLink: element.tagName === 'A' || element.getAttribute('role') === 'link',
      isInput: ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName),
      isContentEditable: element.isContentEditable || false,
      associatedLabel,
      selectedOptionText,
      parentText,
      formContext: formName,
      pageSection: landmarkRole,
      pageSectionLabel: landmarkLabel,
      nearestHeading,
      pageTitle: document.title,
      pageUrl: window.location.href,
      rect: {
        top: Math.round(rect.top),
        left: Math.round(rect.left),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        centerX: Math.round(rect.left + rect.width / 2),
        centerY: Math.round(rect.top + rect.height / 2),
        devicePixelRatio: window.devicePixelRatio || 1
      }
    };
  }

  function getVisibleText(element) {
    if (element.tagName === 'INPUT') {
      // Only the placeholder is safe to surface — the value may be a secret.
      return element.placeholder || '';
    }
    if (element.tagName === 'IMG') {
      return element.alt || '';
    }
    
    const childNodes = element.childNodes;
    let text = '';
    
    for (let i = 0; i < childNodes.length; i++) {
      const node = childNodes[i];
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent;
      }
    }
    
    text = text.trim();
    if (text) return text.slice(0, 100);
    
    return (element.innerText || element.textContent || '').trim().slice(0, 100);
  }

  function generateStepTitle(element, actionType) {
    const metadata = getElementMetadata(element);
    const tag = element.tagName;
    const role = metadata.role;
    
    let elementLabel = getElementLabel(element, metadata);
    elementLabel = truncateText(elementLabel, 40);
    
    const actionVerbs = {
      click: 'Click',
      input: 'Enter text in',
      select: 'Select',
      check: 'Check',
      uncheck: 'Uncheck',
      hover: 'Hover over'
    };
    
    const verb = actionVerbs[actionType] || 'Interact with';
    
    const elementTypes = {
      BUTTON: 'Button',
      A: 'Link',
      INPUT: getInputTypeName(metadata.type),
      TEXTAREA: 'Text Area',
      SELECT: 'Dropdown',
      IMG: 'Image',
      LABEL: 'Label',
      CHECKBOX: 'Checkbox',
      RADIO: 'Radio Button'
    };
    
    let elementTypeName = elementTypes[tag] || '';
    
    if (role === 'button') elementTypeName = 'Button';
    else if (role === 'link') elementTypeName = 'Link';
    else if (role === 'tab') elementTypeName = 'Tab';
    else if (role === 'menuitem') elementTypeName = 'Menu Item';
    else if (role === 'checkbox') elementTypeName = 'Checkbox';
    else if (role === 'radio') elementTypeName = 'Radio Button';
    
    if (elementLabel && elementTypeName) {
      return `${verb} "${elementLabel}" ${elementTypeName}`;
    } else if (elementLabel) {
      return `${verb} "${elementLabel}"`;
    } else if (elementTypeName) {
      return `${verb} ${elementTypeName}`;
    } else if (metadata.nearestHeading) {
      // Last resort before "Element": anchor the step to the section heading
      return `${verb} in "${truncateText(metadata.nearestHeading, 40)}"`;
    } else {
      return `${verb} Element`;
    }
  }

  function generateStepDescription(element, actionType) {
    const metadata = getElementMetadata(element);
    const label = getElementLabel(element, metadata);
    const tag = element.tagName;
    const role = metadata.role;
    
    const truncatedLabel = truncateText(label, 50);
    
    const elementDescription = getElementDescription(tag, role, metadata);
    
    switch (actionType) {
      case 'click':
        if (metadata.isButton || role === 'button') {
          return `User clicks the "${truncatedLabel || 'Submit'}" button${getButtonContext(metadata)}.`;
        }
        if (metadata.isLink || tag === 'A') {
          const href = metadata.href;
          if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
            return `User clicks the "${truncatedLabel || 'link'}" link to navigate to another page.`;
          }
          return `User clicks the "${truncatedLabel || 'link'}" link.`;
        }
        if (tag === 'INPUT' && metadata.type === 'checkbox') {
          return `User ${element.checked ? 'checks' : 'unchecks'} the "${truncatedLabel || 'checkbox'}" option.`;
        }
        if (tag === 'INPUT' && metadata.type === 'radio') {
          return `User selects the "${truncatedLabel || 'radio'}" option.`;
        }
        return `User clicks ${elementDescription}${truncatedLabel ? ` labeled "${truncatedLabel}"` : ''}.`;
        
      case 'input':
        if (tag === 'TEXTAREA') {
          return `User enters text in the "${truncatedLabel || 'text area'}" field.`;
        }
        if (tag === 'SELECT') {
          return `User selects an option from the "${truncatedLabel || 'dropdown'}" menu.`;
        }
        return `User enters text in the "${truncatedLabel || getInputTypeName(metadata.type)}" field.`;
        
      default:
        return `User interacts with ${elementDescription}.`;
    }
  }

  function getElementLabel(element, metadata) {
    if (metadata.ariaLabel) return metadata.ariaLabel;

    // Accessible name via aria-labelledby: resolve the referenced elements' text
    try {
      const labelledBy = element.getAttribute && element.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map(id => document.getElementById(id)?.textContent?.trim() || '')
          .filter(Boolean)
          .join(' ')
          .trim();
        if (text) return text.slice(0, 80);
      }
    } catch (e) { /* non-fatal */ }

    if (metadata.title) return metadata.title;
    if (metadata.innerText) return metadata.innerText;
    if (metadata.placeholder) return metadata.placeholder;
    if (metadata.alt) return metadata.alt;
    if (metadata.associatedLabel) return metadata.associatedLabel;
    if (metadata.name) return humanizeString(metadata.name);
    if (metadata.id) return humanizeString(metadata.id);
    if (metadata.dataTestId) return humanizeString(metadata.dataTestId);

    // Nothing on the element itself (icon inside a button, span inside a link):
    // climb to the nearest interactive ancestor and use its label.
    try {
      const interactive = element.closest &&
        element.closest('button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], label');
      if (interactive && interactive !== element) {
        const t = (
          interactive.getAttribute('aria-label') ||
          interactive.innerText ||
          interactive.textContent ||
          ''
        ).trim().replace(/\s+/g, ' ');
        if (t) return t.slice(0, 80);
      }
    } catch (e) { /* non-fatal */ }

    return '';
  }

  function getInputTypeName(type) {
    const typeNames = {
      text: 'Text Field',
      email: 'Email Field',
      password: 'Password Field',
      search: 'Search Field',
      tel: 'Phone Field',
      url: 'URL Field',
      number: 'Number Field',
      date: 'Date Picker',
      file: 'File Input',
      checkbox: 'Checkbox',
      radio: 'Radio Button',
      submit: 'Submit Button',
      button: 'Button'
    };
    return typeNames[type] || 'Input Field';
  }

  function getElementDescription(tag, role, metadata) {
    if (role) {
      const roleDescriptions = {
        button: 'the button',
        link: 'the link',
        tab: 'the tab',
        menuitem: 'the menu item',
        checkbox: 'the checkbox',
        radio: 'the radio button',
        textbox: 'the text field',
        combobox: 'the dropdown'
      };
      if (roleDescriptions[role]) return roleDescriptions[role];
    }
    
    const tagDescriptions = {
      BUTTON: 'the button',
      A: 'the link',
      INPUT: `the ${getInputTypeName(metadata.type).toLowerCase()}`,
      TEXTAREA: 'the text area',
      SELECT: 'the dropdown',
      LABEL: 'the label',
      IMG: 'the image'
    };
    
    return tagDescriptions[tag] || 'the element';
  }

  function getButtonContext(metadata) {
    if (metadata.type === 'submit') return ' to submit the form';
    if (metadata.name?.toLowerCase().includes('cancel')) return ' to cancel the action';
    if (metadata.name?.toLowerCase().includes('save')) return ' to save changes';
    if (metadata.name?.toLowerCase().includes('delete')) return ' to delete the item';
    return '';
  }

  function humanizeString(str) {
    if (!str) return '';
    return str
      .replace(/[-_]/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/\b\w/g, c => c.toUpperCase())
      .trim();
  }

  function truncateText(text, maxLength) {
    if (!text) return '';
    text = text.trim();
    if (text.length <= maxLength) return text;
    return text.slice(0, maxLength - 3).trim() + '...';
  }

  function isInteractable(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;

    // Standard HTML interactive elements
    const interactableTags = ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY', 'DETAILS'];
    if (interactableTags.includes(element.tagName)) return true;

    // ARIA roles — extended set covering modern component libraries
    const role = element.getAttribute('role');
    const interactableRoles = [
      'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option',
      'switch', 'treeitem', 'gridcell', 'columnheader', 'rowheader',
      'combobox', 'listbox', 'spinbutton', 'slider', 'searchbox',
      'menuitemcheckbox', 'menuitemradio', 'menubar', 'toolbar'
    ];
    if (role && interactableRoles.includes(role)) return true;

    // contenteditable (rich text editors — Notion, Quill, Slate, etc.)
    if (element.isContentEditable) return true;

    // Inline onclick handler
    if (element.getAttribute('onclick')) return true;

    // tabindex=0 marks intentionally focusable custom elements
    if (element.getAttribute('tabindex') === '0') return true;

    // Cursor:pointer is the most reliable signal for custom clickable elements
    try {
      const style = window.getComputedStyle(element);
      if (style.cursor === 'pointer') return true;
    } catch (_) {}

    // React synthetic event handlers — React attaches to fiber
    // __reactFiberXXX or __reactInternalInstanceXXX
    const reactKey = Object.keys(element).find(
      k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance')
    );
    if (reactKey) {
      try {
        let fiber = element[reactKey];
        while (fiber) {
          const props = fiber.memoizedProps || fiber.pendingProps;
          if (props && (props.onClick || props.onMouseDown || props.onPointerDown)) return true;
          fiber = fiber.return;
          if (fiber && fiber.stateNode === document) break;
        }
      } catch (_) {}
    }

    // Vue 3: __vueParentComponent
    if (element.__vueParentComponent || element._vei?.click) return true;

    // Angular: __ngContext__ or ng-click
    if (element.__ngContext__ || element.getAttribute('ng-click') || element.getAttribute('(click)')) return true;

    // data-action, data-click, data-href are common patterns in custom UIs
    if (
      element.hasAttribute('data-action') ||
      element.hasAttribute('data-click') ||
      element.hasAttribute('data-href') ||
      element.hasAttribute('data-url') ||
      element.hasAttribute('data-link')
    ) return true;

    return false;
  }

  /**
   * Walk up the DOM to find the most semantically meaningful interactive ancestor.
   * e.g. if user clicks <span> inside <button>, return the <button>.
   * If user clicks icon inside <div role="button">, return the div.
   */
  function findInteractableTarget(element) {
    if (!element) return null;
    let current = element;
    let depth = 0;
    while (current && depth < 5) {
      if (isInteractable(current)) return current;
      // Don't walk past landmarks — they aren't the button
      const tag = current.tagName;
      if (['MAIN', 'NAV', 'HEADER', 'FOOTER', 'SECTION', 'ARTICLE', 'FORM', 'BODY'].includes(tag)) break;
      current = current.parentElement;
      depth++;
    }
    // Fall back to original element if nothing found up the tree
    return isInteractable(element) ? element : null;
  }

  function isOverlayElement(element) {
    let current = element;
    while (current) {
      if (current.id === OVERLAY_ID || 
          current.id === 'flowcapture-side-panel-host' ||
          current.classList?.contains('flowcapture-overlay') ||
          current.hasAttribute?.('data-flowcapture-panel')) {
        return true;
      }
      if (current.getRootNode?.() instanceof ShadowRoot) {
        const host = current.getRootNode().host;
        if (host?.id === 'flowcapture-side-panel-host' || 
            host?.hasAttribute?.('data-flowcapture-panel')) {
          return true;
        }
      }
      current = current.parentElement;
    }
    return false;
  }

  function startCapture() {
    isCapturing = true;
    isPaused = false;

    if (window.FlowCaptureOverlay) {
      window.FlowCaptureOverlay.startRecording();
    }

    injectOverlay();
    setupMutationObserver();
  }

  function stopCapture() {
    // A field still being typed in when the user hits Stop must not be lost
    if (pendingInputField) {
      commitPendingInput();
    }

    isCapturing = false;
    isPaused = false;

    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    if (pendingDomChangeTimeout) {
      clearTimeout(pendingDomChangeTimeout);
      pendingDomChangeTimeout = null;
    }

    if (window.FlowCaptureOverlay) {
      window.FlowCaptureOverlay.stopRecording(false);
    }

    window.postMessage({
      type: 'FLOWCAPTURE_SESSION_ENDED',
      success: true
    }, window.location.origin);
  }

  // Selectors that identify sensitive inputs that must be masked in screenshots
  const SENSITIVE_INPUT_SELECTORS = [
    'input[type="password"]',
    'input[autocomplete="cc-number"]',
    'input[autocomplete="cc-csc"]',
    'input[autocomplete="cc-exp"]',
    'input[autocomplete="cc-exp-month"]',
    'input[autocomplete="cc-exp-year"]',
    'input[name*="ssn"]',
    'input[name*="social"]',
    'input[name*="credit"]',
    'input[name*="card"]',
    'input[name*="cvv"]',
    'input[name*="cvc"]',
    'input[id*="ssn"]',
    'input[id*="credit"]',
    'input[id*="card-number"]',
  ].join(',');

  // True for password/credit-card/SSN-style fields whose values must never be
  // captured into screenshots OR step metadata.
  function isSensitiveField(element) {
    if (!element || element.tagName !== 'INPUT') return false;
    if (element.type === 'password') return true;
    try {
      return element.matches(SENSITIVE_INPUT_SELECTORS);
    } catch {
      return false;
    }
  }

  const MASK_ATTR = 'data-flowcapture-mask';

  // Overlay opaque rectangles over sensitive fields before a screenshot.
  // Returns a cleanup function that removes the overlays.
  function maskSensitiveFields() {
    const sensitiveEls = document.querySelectorAll(SENSITIVE_INPUT_SELECTORS);
    const masks = [];

    sensitiveEls.forEach((el) => {
      try {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;

        const mask = document.createElement('div');
        mask.setAttribute(MASK_ATTR, '1');
        mask.style.cssText = `
          position: fixed;
          left: ${rect.left}px;
          top: ${rect.top}px;
          width: ${rect.width}px;
          height: ${rect.height}px;
          background: #1a1a1a;
          z-index: 2147483647;
          pointer-events: none;
          border-radius: 3px;
        `;
        document.body.appendChild(mask);
        masks.push(mask);
      } catch (_) {}
    });

    return function removeMasks() {
      masks.forEach((m) => { if (m.parentNode) m.remove(); });
    };
  }

  function prepareForScreenshot(data) {
    const element = data?.selector ? document.querySelector(data.selector) : null;

    if (element) {
      element.scrollIntoView({ block: 'center', behavior: 'instant' });
    }

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        sendToBackground({ type: MessageTypes.READY_FOR_CAPTURE, data: { ready: true } });
      });
    });
  }

  async function injectOverlay() {
    if (document.getElementById(OVERLAY_ID)) return;
    
    try {
      const overlayScript = document.createElement('script');
      overlayScript.src = chrome.runtime.getURL('overlay/overlay.js');
      overlayScript.onload = () => overlayScript.remove();
      (document.head || document.documentElement).appendChild(overlayScript);
    } catch (e) {
      console.log('[FlowCapture] Overlay injection failed:', e);
    }
  }

  function handleMouseOver(event) {
    if (!isCapturing || isPaused) return;
    if (isOverlayElement(event.target)) return;

    // Walk up to the most meaningful interactive ancestor for the highlight
    const element = findInteractableTarget(event.target);
    if (!element) return;

    if (window.FlowCaptureOverlay) {
      window.FlowCaptureOverlay.showHighlight(element);
    }
  }

  function handleMouseOut(event) {
    if (!isCapturing || isPaused) return;
    
    if (window.FlowCaptureOverlay) {
      window.FlowCaptureOverlay.hideHighlight();
    }
  }

  /**
   * Geometry stored with every step (Product plan Phase 1): the viewer needs
   * viewport + scroll + click point + element rect to draw the spotlight,
   * marker and auto-zoom at render time. All values are CSS pixels.
   */
  function getCaptureGeometry(event) {
    return {
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1
      },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      clickPoint: event && typeof event.clientX === 'number'
        ? { x: Math.round(event.clientX), y: Math.round(event.clientY) }
        : null,
      capturedAt: Date.now()
    };
  }

  // Pre-click screenshot: taken on pointerdown, BEFORE the page reacts (menus
  // close, navigation starts), so the shot shows the state the user acted on.
  // handleClick consumes it; if the click never follows it simply expires.
  let pendingShot = null;
  const PENDING_SHOT_TTL_MS = 3000;

  async function takeCleanScreenshot() {
    const overlayEl = document.getElementById('flowcapture-overlay');
    const panelEl = document.getElementById('flowcapture-side-panel-host');
    let removeMasks = null;
    try {
      if (overlayEl) overlayEl.style.visibility = 'hidden';
      if (panelEl) panelEl.style.visibility = 'hidden';
      // One frame is enough to repaint without our UI — pointerdown-to-shot
      // must stay fast so the capture beats any page reaction.
      await new Promise(resolve => requestAnimationFrame(resolve));
      removeMasks = maskSensitiveFields();
      const response = await requestScreenshotWithTimeout(8000);
      return response?.dataUrl || null;
    } finally {
      try { if (removeMasks) removeMasks(); } catch {}
      if (overlayEl) overlayEl.style.visibility = '';
      if (panelEl) panelEl.style.visibility = '';
    }
  }

  function handlePointerDown(event) {
    if (!isCapturing || isPaused) return;
    const element = findInteractableTarget(event.target) || event.target;
    if (isOverlayElement(element)) return;
    if (!isInteractable(element)) return;

    pendingShot = {
      target: element,
      geometry: getCaptureGeometry(event),
      takenAt: Date.now(),
      promise: takeCleanScreenshot().catch(() => null)
    };
  }

  /**
   * 150ms accent flash around a captured element: confirms the capture and
   * previews the highlight the reader will see. Drawn AFTER the pointerdown
   * screenshot, so it never appears in the stored image.
   */
  function flashCapturedElement(rect) {
    if (!rect || !document.body) return;
    try {
      const flash = document.createElement('div');
      flash.setAttribute('data-flowcapture-ui', '1');
      flash.style.cssText = `
        position: fixed;
        left: ${rect.left - 4}px;
        top: ${rect.top - 4}px;
        width: ${rect.width + 8}px;
        height: ${rect.height + 8}px;
        border: 2px solid #6366f1;
        border-radius: 6px;
        box-shadow: 0 0 12px rgba(99, 102, 241, 0.6);
        pointer-events: none;
        z-index: 2147483647;
        opacity: 1;
        transition: opacity 120ms ease-out;
      `;
      document.body.appendChild(flash);
      setTimeout(() => { flash.style.opacity = '0'; }, 150);
      setTimeout(() => { flash.remove(); }, 300);
    } catch (_) { /* cosmetic only */ }
  }

  async function handleClick(event) {
    if (!isCapturing || isPaused) return;

    // Walk up to find the real interactive target (e.g. <span> inside <button>)
    const element = findInteractableTarget(event.target) || event.target;

    if (isOverlayElement(element)) return;
    if (!isInteractable(element)) return;

    if (element === lastElement && Date.now() - lastCaptureTime < DEBOUNCE_MS) return;
    lastElement = element;
    lastCaptureTime = Date.now();
    lastClickedElement = element;

    const selector = generateSelector(element);
    if (!selector) return;

    // Capture element metadata NOW (before async ops) so the rect is correct
    // even if the element is removed from DOM after the click (SPA navigation, etc.)
    const elementMetadata = getElementMetadata(element);
    const actionType = 'click';
    const title = generateStepTitle(element, actionType);
    const description = generateStepDescription(element, actionType);

    let screenshotDataUrl = null;
    let geometry = null;

    // Preferred path: consume the screenshot taken on pointerdown — it shows
    // the page BEFORE it reacted to the click (menu still open, pre-navigation).
    const shot = pendingShot;
    pendingShot = null;
    if (shot && Date.now() - shot.takenAt < PENDING_SHOT_TTL_MS) {
      try {
        screenshotDataUrl = await shot.promise;
      } catch (e) { /* fall through to on-click capture */ }
      if (screenshotDataUrl) {
        geometry = shot.geometry;
        // The pointerdown press point is the true click location
        if (!geometry.clickPoint && typeof event.clientX === 'number') {
          geometry.clickPoint = { x: Math.round(event.clientX), y: Math.round(event.clientY) };
        }
      }
    }

    // Fallback: no usable pre-shot (pointerdown missed, SW slow) — capture now.
    if (!screenshotDataUrl) {
      geometry = getCaptureGeometry(event);
      try {
        // Re-measure the rect just before the fallback shot: post-click layout
        // shifts can move the element since the click-time measurement.
        if (element.isConnected) {
          const freshRect = element.getBoundingClientRect();
          if (freshRect.width > 0 && freshRect.height > 0 &&
              freshRect.bottom > 0 && freshRect.right > 0 &&
              freshRect.top < window.innerHeight && freshRect.left < window.innerWidth) {
            elementMetadata.rect = {
              top: Math.round(freshRect.top),
              left: Math.round(freshRect.left),
              width: Math.round(freshRect.width),
              height: Math.round(freshRect.height),
              centerX: Math.round(freshRect.left + freshRect.width / 2),
              centerY: Math.round(freshRect.top + freshRect.height / 2),
              devicePixelRatio: window.devicePixelRatio || 1
            };
          }
        }
        screenshotDataUrl = await takeCleanScreenshot();
      } catch (e) {
        console.log('[FlowCapture] Screenshot capture failed:', e);
      }
    }

    // Geometry rides along in metadata; the viewer draws highlight/zoom from it
    elementMetadata.viewport = geometry.viewport;
    elementMetadata.scroll = geometry.scroll;
    elementMetadata.clickPoint = geometry.clickPoint;
    elementMetadata.capturedAt = geometry.capturedAt;
    elementMetadata.action = actionType;

    // Confirm the capture to the user (after the shot, so never in the image)
    flashCapturedElement(elementMetadata.rect);

    const clientStepId = `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const step = {
      clientStepId: clientStepId,
      action: actionType,
      actionType: actionType,
      title: title,
      description: description,
      selector: selector,
      url: window.location.href,
      pageTitle: document.title,
      screenshotDataUrl: screenshotDataUrl,
      elementMetadata: elementMetadata,
      timestamp: Date.now()
    };

    if (window.FlowCaptureOverlay) {
      window.FlowCaptureOverlay.incrementStepCount();
      window.FlowCaptureOverlay.addCapturedStep(step);
    }

    sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
  }

  // ONE step per field (Product plan Phase 3): typing marks the field dirty;
  // the step is committed on blur or Enter with the FINAL value — never per
  // keystroke, never a step for every 1s of typing.
  let pendingInputField = null; // { element, firstEditAt }

  function handleInput(event) {
    if (!isCapturing || isPaused) return;

    const element = event.target;
    if (isOverlayElement(element)) return;
    // SELECTs commit via their own 'change' handler; text fields commit on blur.
    if (!['INPUT', 'TEXTAREA'].includes(element.tagName)) return;

    if (pendingInputField && pendingInputField.element !== element) {
      // Focus moved between fields without a focusout we caught — commit the old one
      commitPendingInput();
    }
    if (!pendingInputField) {
      pendingInputField = { element, firstEditAt: Date.now() };
    }
  }

  async function commitPendingInput(opts = {}) {
    const pending = pendingInputField;
    pendingInputField = null;
    if (!pending) return;
    pending.awaitAck = !!opts.awaitAck;
    const element = pending.element;
    if (!element || !element.isConnected) return;

    const selector = generateSelector(element);
    if (!selector) return;

    // Capture a CLEAN screenshot for input steps — no drawn-in focus ring (the
    // viewer draws the highlight from the stored rect; pixels stay untouched).
    let screenshotDataUrl = null;
    const isPasswordField = element.type === 'password';

    if (!isPasswordField) {
      try {
        screenshotDataUrl = await takeCleanScreenshot();
      } catch (e) {
        // Screenshot failure is non-fatal for input steps
      }
    }

    const actionType = 'input';
    const title = generateStepTitle(element, actionType);
    const description = generateStepDescription(element, actionType);
    const clientStepId = `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

    const elementMetadata = getElementMetadata(element);
    const geometry = getCaptureGeometry(null);
    elementMetadata.viewport = geometry.viewport;
    elementMetadata.scroll = geometry.scroll;
    // No pointer event for inputs: anchor to the field's center
    elementMetadata.clickPoint = elementMetadata.rect
      ? { x: elementMetadata.rect.centerX, y: elementMetadata.rect.centerY }
      : null;
    elementMetadata.capturedAt = geometry.capturedAt;
    elementMetadata.action = actionType;

    const step = {
      clientStepId: clientStepId,
      action: actionType,
      actionType: actionType,
      title: title,
      description: description,
      selector: selector,
      url: window.location.href,
      pageTitle: document.title,
      screenshotDataUrl: screenshotDataUrl,
      elementMetadata: elementMetadata,
      timestamp: Date.now()
    };

    if (window.FlowCaptureOverlay) {
      window.FlowCaptureOverlay.incrementStepCount();
      window.FlowCaptureOverlay.addCapturedStep(step);
    }

    if (pending.awaitAck) {
      // Stop-time flush: the SW is waiting on our response before it snapshots
      // the step list, so the step must be ACKNOWLEDGED, not just posted.
      try { window.__fcWidget?.onStepCaptured(step); } catch (_) {}
      try { await chrome.runtime.sendMessage({ type: MessageTypes.STEP_CAPTURED, data: step }); } catch (_) {}
    } else {
      sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
    }
  }

  async function handleKeyDown(event) {
    if (!isCapturing || isPaused) return;
    if (isOverlayElement(event.target)) return;

    const key = event.key;
    const target = event.target;

    // Enter on a form element = form submission. TEXTAREA is excluded: Enter
    // there inserts a newline, it doesn't submit — treating it as a submit
    // produced bogus "Submit form" steps and split one input into several.
    if (key === 'Enter' && (target.tagName === 'INPUT' || target.tagName === 'BUTTON')) {
      // Commit the in-progress input step FIRST so steps stay in action order
      if (pendingInputField && pendingInputField.element === target) {
        await commitPendingInput();
      }

      // Only capture if there's an associated form (prevents capturing every Enter keystroke)
      const form = target.closest('form');
      if (!form && target.tagName !== 'BUTTON') return;

      const now = Date.now();
      if (now - lastCaptureTime < DEBOUNCE_MS) return;
      lastCaptureTime = now;

      let screenshotDataUrl = null;
      try {
        const removeMasks = maskSensitiveFields();
        try {
          const response = await requestScreenshotWithTimeout(8000);
          if (response?.dataUrl) screenshotDataUrl = response.dataUrl;
        } finally {
          removeMasks();
        }
      } catch (_) {}

      const metadata = getElementMetadata(target);
      const formLabel = form
        ? (form.getAttribute('aria-label') || form.id || 'form')
        : null;

      const step = {
        clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        action: 'input',
        actionType: 'input',
        title: formLabel ? `Submit "${formLabel}"` : 'Submit Form',
        description: `User presses Enter to submit the ${formLabel ? `"${formLabel}" ` : ''}form.`,
        selector: generateSelector(target),
        url: window.location.href,
        pageTitle: document.title,
        screenshotDataUrl,
        elementMetadata: { ...metadata, keyPressed: 'Enter', isFormSubmit: true },
        timestamp: Date.now()
      };

      if (window.FlowCaptureOverlay) {
        window.FlowCaptureOverlay.incrementStepCount();
        window.FlowCaptureOverlay.addCapturedStep(step);
      }
      sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
    }

    // Escape key = dismissing dialog/modal/dropdown
    if (key === 'Escape') {
      const now = Date.now();
      if (now - lastCaptureTime < DEBOUNCE_MS) return;
      // Only capture Escape if there's actually a modal/dialog open
      const dialog = document.querySelector('[role="dialog"], [role="alertdialog"], .modal, [data-modal], [aria-modal="true"]');
      if (!dialog) return;
      lastCaptureTime = now;

      const step = {
        clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        action: 'click',
        actionType: 'click',
        title: 'Dismiss Dialog',
        description: 'User presses Escape to close the dialog.',
        selector: null,
        url: window.location.href,
        pageTitle: document.title,
        screenshotDataUrl: null,
        elementMetadata: { keyPressed: 'Escape', pageTitle: document.title, pageUrl: window.location.href },
        timestamp: Date.now()
      };

      sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
    }
  }

  function handleScroll() {
    if (!isCapturing || isPaused) return;
    const now = Date.now();
    if (now - lastScrollCapture < SCROLL_DEBOUNCE_MS) return;

    // Only capture significant scrolls (more than 40% of viewport height)
    const scrollY = window.scrollY || window.pageYOffset;
    const viewportH = window.innerHeight;
    // We store scroll position at capture time to compare on next scroll
    if (!handleScroll._lastY) handleScroll._lastY = 0;
    const delta = Math.abs(scrollY - handleScroll._lastY);
    if (delta < viewportH * 0.4) return;

    handleScroll._lastY = scrollY;
    lastScrollCapture = now;

    const direction = scrollY > (handleScroll._prevY || 0) ? 'down' : 'up';
    handleScroll._prevY = scrollY;

    const step = {
      clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      action: 'scroll',
      actionType: 'scroll',
      title: `Scroll ${direction === 'down' ? 'Down' : 'Up'} Page`,
      description: `User scrolls ${direction} the page.`,
      selector: null,
      url: window.location.href,
      pageTitle: document.title,
      screenshotDataUrl: null,
      elementMetadata: { scrollY: Math.round(scrollY), scrollDirection: direction, pageTitle: document.title, pageUrl: window.location.href },
      timestamp: Date.now()
    };

    sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
  }

  /**
   * MutationObserver is disabled: it caused every click to be recorded twice
   * because most modern SPAs open a dropdown/tooltip/popover on click, which
   * the observer mistook for a separate navigation event and added a 2nd step.
   */
  function setupMutationObserver() {
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    return; // disabled

    // Dead code below kept for reference only
    mutationObserver = new MutationObserver((mutations) => {
      if (!isCapturing || isPaused) return;
      let significantChange = null;

      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (isOverlayElement(node)) continue;

          const tag = node.tagName;
          const role = node.getAttribute?.('role');

          // Detect modal/dialog appearing
          if (
            role === 'dialog' || role === 'alertdialog' ||
            node.getAttribute?.('aria-modal') === 'true' ||
            node.classList?.contains('modal') ||
            node.classList?.contains('dialog') ||
            node.hasAttribute?.('data-modal')
          ) {
            significantChange = { type: 'modal', label: node.getAttribute?.('aria-label') || node.querySelector?.('h1,h2,h3')?.textContent?.trim() || 'dialog' };
            break;
          }

          // Detect dropdown/menu appearing
          if (
            role === 'listbox' || role === 'menu' || role === 'combobox' ||
            node.classList?.contains('dropdown') ||
            node.classList?.contains('popover') ||
            node.classList?.contains('menu')
          ) {
            significantChange = { type: 'dropdown', label: node.getAttribute?.('aria-label') || 'menu' };
            break;
          }

          // Detect toast/notification appearing
          if (
            role === 'alert' || role === 'status' || role === 'log' ||
            node.classList?.contains('toast') ||
            node.classList?.contains('notification') ||
            node.classList?.contains('snackbar') ||
            node.classList?.contains('alert')
          ) {
            const text = node.textContent?.trim().slice(0, 100);
            significantChange = { type: 'notification', label: text || 'notification' };
            break;
          }
        }
        if (significantChange) break;
      }

      if (!significantChange) return;

      // Debounce — only capture DOM changes within DOM_CHANGE_WINDOW_MS after a click
      if (Date.now() - lastCaptureTime > DOM_CHANGE_WINDOW_MS * 3) return;
      if (pendingDomChangeTimeout) clearTimeout(pendingDomChangeTimeout);

      pendingDomChangeTimeout = setTimeout(async () => {
        let screenshotDataUrl = null;
        try {
          const removeMasks = maskSensitiveFields();
          try {
            const response = await requestScreenshotWithTimeout(8000);
            if (response?.dataUrl) screenshotDataUrl = response.dataUrl;
          } finally {
            removeMasks();
          }
        } catch (_) {}

        const typeLabels = { modal: 'Dialog Opens', dropdown: 'Menu Opens', notification: 'Notification Appears' };
        const typeDescriptions = {
          modal: `A dialog "${significantChange.label}" appears after the previous action.`,
          dropdown: `A dropdown menu appears after the previous action.`,
          notification: `A notification appears: "${significantChange.label}".`
        };

        const step = {
          clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          action: 'click',
          actionType: 'click',
          title: typeLabels[significantChange.type] || 'UI Change',
          description: typeDescriptions[significantChange.type] || 'The UI changed after the previous action.',
          selector: null,
          url: window.location.href,
          pageTitle: document.title,
          screenshotDataUrl,
          elementMetadata: { domChange: significantChange, pageTitle: document.title, pageUrl: window.location.href },
          timestamp: Date.now()
        };

        if (window.FlowCaptureOverlay) {
          window.FlowCaptureOverlay.incrementStepCount();
          window.FlowCaptureOverlay.addCapturedStep(step);
        }
        sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
      }, 300);
    });

    mutationObserver.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true
    });
  }

  // ─── Drag & Drop ─────────────────────────────────────────────────────────────
  let dragSource = null;
  function handleDragStart(event) {
    if (!isCapturing || isPaused) return;
    dragSource = event.target;
  }

  async function handleDrop(event) {
    if (!isCapturing || isPaused) return;
    if (isOverlayElement(event.target)) return;

    const now = Date.now();
    if (now - lastCaptureTime < DEBOUNCE_MS) return;
    lastCaptureTime = now;

    let screenshotDataUrl = null;
    try {
      const removeMasks = maskSensitiveFields();
      try {
        const response = await requestScreenshotWithTimeout(8000);
        if (response?.dataUrl) screenshotDataUrl = response.dataUrl;
      } finally { removeMasks(); }
    } catch (_) {}

    const sourceLabel = dragSource ? getVisibleText(dragSource).slice(0, 60) : null;
    const targetLabel = getVisibleText(event.target).slice(0, 60);

    const step = {
      clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      action: 'click', actionType: 'click',
      title: sourceLabel ? `Drag "${sourceLabel}" to ${targetLabel || 'target'}` : 'Drag and Drop Item',
      description: `User drags${sourceLabel ? ` "${sourceLabel}"` : ' an item'} and drops it${targetLabel ? ` onto "${targetLabel}"` : ''}.`,
      selector: generateSelector(event.target),
      url: window.location.href, pageTitle: document.title,
      screenshotDataUrl,
      elementMetadata: { ...getElementMetadata(event.target), isDragDrop: true, dragSourceText: sourceLabel, pageTitle: document.title, pageUrl: window.location.href },
      timestamp: Date.now()
    };
    dragSource = null;
    if (window.FlowCaptureOverlay) { window.FlowCaptureOverlay.incrementStepCount(); window.FlowCaptureOverlay.addCapturedStep(step); }
    sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
  }

  // ─── File Upload ──────────────────────────────────────────────────────────────
  async function handleFileChange(event) {
    if (!isCapturing || isPaused) return;
    const input = event.target;
    if (input.tagName !== 'INPUT' || input.type !== 'file') return;
    if (!input.files || input.files.length === 0) return;
    if (isOverlayElement(input)) return;

    const now = Date.now();
    if (now - lastCaptureTime < DEBOUNCE_MS) return;
    lastCaptureTime = now;

    const fileNames = Array.from(input.files).map(f => f.name).join(', ').slice(0, 80);
    const fieldLabel = getElementLabel(input, getElementMetadata(input)) || 'file';

    let screenshotDataUrl = null;
    try {
      const removeMasks = maskSensitiveFields();
      try {
        const response = await requestScreenshotWithTimeout(8000);
        if (response?.dataUrl) screenshotDataUrl = response.dataUrl;
      } finally { removeMasks(); }
    } catch (_) {}

    const step = {
      clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      action: 'input', actionType: 'input',
      title: `Upload File via "${fieldLabel}"`,
      description: `User uploads ${input.files.length > 1 ? `${input.files.length} files` : `"${fileNames}"`} using the "${fieldLabel}" file input.`,
      selector: generateSelector(input),
      url: window.location.href, pageTitle: document.title,
      screenshotDataUrl,
      elementMetadata: { ...getElementMetadata(input), isFileUpload: true, fileNames, fileCount: input.files.length, pageTitle: document.title, pageUrl: window.location.href },
      timestamp: Date.now()
    };
    if (window.FlowCaptureOverlay) { window.FlowCaptureOverlay.incrementStepCount(); window.FlowCaptureOverlay.addCapturedStep(step); }
    sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
  }

  // ─── Clipboard (Copy/Paste) ───────────────────────────────────────────────────
  async function handlePaste(event) {
    if (!isCapturing || isPaused) return;
    if (isOverlayElement(event.target)) return;
    const target = event.target;
    if (!['INPUT', 'TEXTAREA'].includes(target.tagName) && !target.isContentEditable) return;

    const now = Date.now();
    if (now - lastCaptureTime < 800) return; // longer debounce for paste
    lastCaptureTime = now;

    const fieldLabel = getElementLabel(target, getElementMetadata(target)) || target.tagName.toLowerCase();
    // Do not record pasted content for sensitive fields (passwords, card data).
    const sensitive = isSensitiveField(target);
    const text = sensitive ? '' : (event.clipboardData?.getData('text')?.slice(0, 50) || '');

    const step = {
      clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      action: 'input', actionType: 'input',
      title: `Paste into "${fieldLabel}"`,
      description: `User pastes${text ? ` "${text}${text.length >= 50 ? '...' : ''}"` : ' content'} into the "${fieldLabel}" field.`,
      selector: generateSelector(target),
      url: window.location.href, pageTitle: document.title,
      screenshotDataUrl: null,
      elementMetadata: { ...getElementMetadata(target), isPaste: true, pastedTextPreview: text, pageTitle: document.title, pageUrl: window.location.href },
      timestamp: Date.now()
    };
    if (window.FlowCaptureOverlay) { window.FlowCaptureOverlay.incrementStepCount(); window.FlowCaptureOverlay.addCapturedStep(step); }
    sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
  }

  // ─── Right-click / Context Menu ───────────────────────────────────────────────
  async function handleContextMenu(event) {
    if (!isCapturing || isPaused) return;
    if (isOverlayElement(event.target)) return;
    const element = findInteractableTarget(event.target) || event.target;

    const now = Date.now();
    if (now - lastCaptureTime < DEBOUNCE_MS) return;
    lastCaptureTime = now;

    let screenshotDataUrl = null;
    let highlightBox = null;
    try {
      if (document.body) {
        highlightBox = document.createElement('div');
        highlightBox.style.cssText = `position:fixed;border:3px solid #8b5cf6;background:rgba(139,92,246,0.15);border-radius:4px;pointer-events:none;z-index:2147483646;`;
        const rect = element.getBoundingClientRect();
        highlightBox.style.left = `${rect.left - 4}px`; highlightBox.style.top = `${rect.top - 4}px`;
        highlightBox.style.width = `${rect.width + 8}px`; highlightBox.style.height = `${rect.height + 8}px`;
        document.body.appendChild(highlightBox);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      const removeMasks = maskSensitiveFields();
      try {
        const response = await requestScreenshotWithTimeout(8000);
        if (response?.dataUrl) screenshotDataUrl = response.dataUrl;
      } finally { removeMasks(); }
    } catch (_) {} finally {
      if (highlightBox?.parentNode) highlightBox.remove();
    }

    const label = getElementLabel(element, getElementMetadata(element)) || 'element';
    const step = {
      clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      action: 'click', actionType: 'click',
      title: `Right-click "${label}"`,
      description: `User right-clicks on "${label}" to open a context menu.`,
      selector: generateSelector(element),
      url: window.location.href, pageTitle: document.title,
      screenshotDataUrl,
      elementMetadata: { ...getElementMetadata(element), isRightClick: true, pageTitle: document.title, pageUrl: window.location.href },
      timestamp: Date.now()
    };
    if (window.FlowCaptureOverlay) { window.FlowCaptureOverlay.incrementStepCount(); window.FlowCaptureOverlay.addCapturedStep(step); }
    sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
  }

  // ─── Focus on complex widgets (date pickers, sliders, etc.) ──────────────────
  let lastFocusedElement = null;
  let lastFocusTime = 0;
  function handleFocusIn(event) {
    if (!isCapturing || isPaused) return;
    if (isOverlayElement(event.target)) return;
    const el = event.target;
    // Only capture focus on non-standard complex widgets
    const role = el.getAttribute('role');
    const complexRoles = ['slider', 'spinbutton', 'combobox', 'listbox', 'tree', 'grid', 'treegrid', 'radiogroup'];
    if (!complexRoles.includes(role) && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return;
    if (el === lastFocusedElement) return;
    lastFocusedElement = el;
    lastFocusTime = Date.now();
  }

  async function handleFocusOut(event) {
    if (!isCapturing || isPaused) return;
    if (isOverlayElement(event.target)) return;
    const el = event.target;

    // Leaving a dirty text field commits its single input step (final value)
    if (pendingInputField && pendingInputField.element === el) {
      commitPendingInput();
      return;
    }

    if (el !== lastFocusedElement) return;

    const role = el.getAttribute('role');
    const complexRoles = ['slider', 'spinbutton'];
    if (!complexRoles.includes(role)) { lastFocusedElement = null; return; }

    // Only capture if user spent time on widget and value changed
    if (Date.now() - lastFocusTime < 500) { lastFocusedElement = null; return; }

    const now = Date.now();
    if (now - lastCaptureTime < DEBOUNCE_MS) { lastFocusedElement = null; return; }
    lastCaptureTime = now;
    lastFocusedElement = null;

    const value = el.getAttribute('aria-valuenow') || el.getAttribute('aria-valuetext') || el.value || '';
    const label = el.getAttribute('aria-label') || el.getAttribute('title') || role;

    const step = {
      clientStepId: `cs-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      action: 'input', actionType: 'input',
      title: `Set "${label}" to ${value}`,
      description: `User sets the "${label}" ${role} to ${value || 'a value'}.`,
      selector: generateSelector(el),
      url: window.location.href, pageTitle: document.title,
      screenshotDataUrl: null,
      elementMetadata: { ...getElementMetadata(el), widgetValue: value, pageTitle: document.title, pageUrl: window.location.href },
      timestamp: Date.now()
    };
    sendToBackground({ type: MessageTypes.STEP_CAPTURED, data: step });
  }

  // ─── Shadow DOM support ───────────────────────────────────────────────────────
  // Shadow DOM hosts are invisible to regular event listeners unless we pierce them.
  // We use event delegation: clicks bubble up through shadow roots to the document in
  // composed event paths. We re-read event.composedPath() to find the real target.
  function getRealTarget(event) {
    try {
      const path = event.composedPath();
      if (path && path.length > 0) return path[0];
    } catch (_) {}
    return event.target;
  }

  // Override existing handlers to use composedPath for Shadow DOM
  const _origHandleClick = handleClick;
  handleClick = async function(event) {
    // Swap real target from composed path before delegating
    try {
      const realTarget = getRealTarget(event);
      if (realTarget !== event.target) {
        Object.defineProperty(event, 'target', { value: realTarget, configurable: true });
      }
    } catch (_) {}
    return _origHandleClick(event);
  };

  // ─── iframe bridging: REMOVED ─────────────────────────────────────────────
  // The old bridge accepted FLOWCAPTURE_IFRAME_STEP postMessages from ANY
  // origin and forwarded them as real steps — any embedded third-party iframe
  // (ad, widget) could inject forged steps (including attacker screenshots)
  // into the user's guide. Its sender half was dead anyway: the manifest uses
  // all_frames: false, so this script never runs inside iframes.

  function setupEventListeners() {
    document.addEventListener('mouseover', handleMouseOver, true);
    document.addEventListener('mouseout', handleMouseOut, true);
    // Screenshot is taken on pointerdown (before the page reacts to the click);
    // the click event then attaches the action record to that pre-shot.
    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('click', handleClick, true);
    document.addEventListener('input', handleInput, true);
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('dragstart', handleDragStart, true);
    document.addEventListener('drop', handleDrop, true);
    document.addEventListener('change', (event) => {
      if (event.target?.tagName === 'SELECT' && isCapturing && !isPaused && !isOverlayElement(event.target)) {
        // Dropdowns commit immediately on change (there is no meaningful blur)
        pendingInputField = { element: event.target, firstEditAt: Date.now() };
        commitPendingInput();
      }
      if (event.target?.tagName === 'INPUT' && event.target?.type === 'file') handleFileChange(event);
    }, true);
    document.addEventListener('paste', handlePaste, true);
    document.addEventListener('contextmenu', handleContextMenu, true);
    document.addEventListener('focusin', handleFocusIn, true);
    document.addEventListener('focusout', handleFocusOut, true);
    window.addEventListener('scroll', handleScroll, { passive: true });
  }

  function setupNavigationListeners() {
    const originalPushState = history.pushState;
    history.pushState = function(...args) {
      originalPushState.apply(this, args);
      reportNavigation();
    };

    const originalReplaceState = history.replaceState;
    history.replaceState = function(...args) {
      originalReplaceState.apply(this, args);
      reportNavigation();
    };

    window.addEventListener('popstate', reportNavigation);
  }

  function reportNavigation() {
    if (isCapturing && !isPaused) {
      sendToBackground({
        type: MessageTypes.NAVIGATION,
        data: { url: window.location.href, title: document.title }
      });
    }
  }

  function setupMessageListener() {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      switch (message.type) {
        case MessageTypes.START_CAPTURE:
          startCapture();
          sendResponse({ success: true });
          break;
        case MessageTypes.STOP_CAPTURE:
          stopCapture();
          sendResponse({ success: true });
          break;
        case MessageTypes.FLUSH_PENDING_INPUT:
          // SW is about to snapshot steps; commit any in-progress input and
          // only respond once the step is acknowledged.
          (async () => {
            try { await commitPendingInput({ awaitAck: true }); } catch (_) {}
            sendResponse({ success: true });
          })();
          return true;
        case MessageTypes.PAUSE_CAPTURE:
          isPaused = true;
          sendResponse({ success: true });
          break;
        case MessageTypes.RESUME_CAPTURE:
          isPaused = false;
          sendResponse({ success: true });
          break;
        case MessageTypes.PREPARE_SCREENSHOT:
          prepareForScreenshot(message.data);
          sendResponse({ success: true });
          break;
        case MessageTypes.PING:
          sendResponse({ pong: true });
          break;
        case 'FLOWCAPTURE_CAPTURE_STARTED':
          if (message.guideId && message.sessionNonce) {
            window.postMessage({
              type: 'FLOWCAPTURE_CAPTURE_STARTED',
              guideId: message.guideId,
              sessionNonce: message.sessionNonce,
              extensionId: chrome.runtime.id
            }, window.location.origin);
            sendResponse({ success: true });
          } else {
            sendResponse({ success: false, error: 'Invalid capture started payload' });
          }
          break;
        case 'FLOWCAPTURE_CAPTURE_COMPLETE':
          if (message.guideId && typeof message.stepCount === 'number' && message.sessionNonce) {
            window.postMessage({
              type: 'FLOWCAPTURE_CAPTURE_COMPLETE',
              guideId: message.guideId,
              stepCount: message.stepCount,
              sessionNonce: message.sessionNonce,
              extensionId: chrome.runtime.id
            }, window.location.origin);
            sendResponse({ success: true });
          } else {
            sendResponse({ success: false, error: 'Invalid completion payload' });
          }
          break;
      }
      return true;
    });
  }

  async function init() {
    document.documentElement.dataset.flowcaptureExtension = chrome.runtime.getManifest().version || 'true';
    
    setupWebAppListener();
    setupEventListeners();
    setupMessageListener();
    setupNavigationListeners();
    connectPort();

    try {
      const state = await chrome.runtime.sendMessage({ type: MessageTypes.GET_STATE });
      // RECORDING SCOPE: activate only when THIS tab is part of the recording
      // (same check as the STATE_UPDATE handler). Without it, every tab opened
      // during a capture started hover-highlighting and burning screenshot
      // budget on unrelated pages.
      const inScope = typeof state?.forTabId === 'number' && (
        (state.capturedTabs || []).includes(state.forTabId) ||
        (state.pendingTabs || []).includes(state.forTabId)
      );
      if (state?.isCapturing && inScope) {
        startCapture();
      }
    } catch (e) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

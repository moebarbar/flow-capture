# FlowCapture product plan: from working to market-leading

Dec 19, 2026 · @Mohammad

FlowCapture’s pipeline works end to end, but the screenshots feel dry because the extension throws away the full screenshot at capture time and keeps only a small crop. Fixing that one decision, then rendering the click guidance at view time instead of baking it into pixels, unlocks everything else in this plan: sharp images, zoom, spotlights, and a viewer people prefer over Scribe.

## Why it feels dry today

The extension destroys the screenshot before it ever reaches the server. In `extension/background/service-worker.js`, `cropScreenshotToElement()` cuts the full-page screenshot down to the clicked element plus 40 CSS pixels of padding, shrinks it to at most 800 px wide, burns a red ring onto the pixels, and re-encodes it as JPEG at 88% quality. Only that crop is uploaded. The original is gone.

Tonight’s test shows the result. The eight screenshots stored in R2 were 592×368, 229×104 and 96×96 pixels. A 96×96 crop of a button has no page around it, so a reader cannot tell where on the screen the button is, and the red ring is baked in so it can never be moved, restyled or removed.

This one design choice causes every complaint in the brief:

| Complaint | Cause in the code |
| --- | --- |
| Screenshots are not clear | 800 px maximum width and JPEG 0.88 on a crop that is already small; retina screens show it blurry at 2× |
| Can’t tell where to click | The crop removes the surrounding page, so there is no context, only a fragment |
| Nothing frames the target | A red ring is drawn into the pixels at capture time; it can’t adapt to the viewer’s size or be edited |
| No zoom | Zoom needs the full frame plus the element’s position; the full frame is discarded |
| Not smooth | Each step waits for `captureVisibleTab`, a crop and a JPEG encode before the next can be taken; Chrome also limits captures to about two per second |

The extension already measures everything needed to do this well. `capture-agent.js` records the element’s `rect` (top, left, width, height, center) and `devicePixelRatio` at capture time, re-measured just before the shot. It just throws the full frame away afterwards. The fix is to keep the frame and move the drawing to the viewer, which is what Scribe and Tango do.

## The bar to beat

People love Scribe and Tango for one reason: a guide looks finished the moment they stop recording. No editing, no cropping, no arrows to draw. FlowCapture has to clear that bar before any extra feature matters.

What the leaders do on every single step, with no user effort:

| What the reader sees | Scribe | Tango | Guidde | FlowCapture today |
| --- | --- | --- | --- | --- |
| Full, sharp screenshot of the page | Yes | Yes | Yes (video frame) | No, a small crop |
| Target framed by a highlight box or ring | Yes, red/brand box | Yes, numbered marker | Yes | Red ring burned into pixels |
| Auto-zoom on the clicked area | Yes | Yes (smart zoom) | Yes (motion zoom) | No |
| Sentence that names the element in plain words | Yes | Yes | Yes | Yes, via Claude |
| Typed text shown as a chip, not a screenshot of keystrokes | Yes | Yes | No | Partly |
| Blur or redact sensitive fields | Yes | Yes | Yes | Yes, via Claude + sharp |
| Live guided mode on the real site (walk the user through) | Scribe Pages, limited | Tango Guidance (their moat) | No | No |
| Export to PDF, HTML, Markdown, Confluence, Notion | Yes | Yes | Yes | Partial |

The gap that matters most is the first three rows. They are also the cheapest to close because the data is already captured. Tango’s live guidance mode is the feature competitors have not matched, and it is the natural destination for FlowCapture once the viewer is right, because the extension already knows every selector and rect.

What “everyone loves to use it” means in practice: a new user records a five-step flow, opens the result, and shares it without editing anything. Time from Stop to a shareable link under ten seconds. That is the target for every phase below.

## Phase 1: the screenshot pipeline

Goal: every step stores one full-resolution screenshot of the whole viewport plus the geometry of the action, and nothing is ever burned into the pixels. Everything in later phases depends on this.

### Capture (extension)

1. Keep the full frame. Delete `cropScreenshotToElement()` from the upload path. Upload the `captureVisibleTab` result as taken: PNG at native device pixels, so a MacBook gives roughly 2880×1800, not 800 px wide.
2. Store geometry, not drawings. With each step, send `viewport {width, height, dpr}`, `element.rect` (already measured in `capture-agent.js`), `clickPoint {x, y}` (the real pointer position from the event, not the element centre), `scroll {x, y}`, and the action type. Save all of it in the `steps.metadata` JSON column that already exists. No new migration is needed.
3. Capture before the page changes. Take the screenshot on `mousedown` or `pointerdown`, not on `click`, so the shot shows the page as it was before navigation or a menu closed. For links that navigate, the current double-`requestAnimationFrame` wait is too slow; the pointerdown shot is the fix.
4. Add a second, optional shot after the action settles (500 ms later or on `load`) and store it as `afterImageUrl`. The viewer can then show before and after, or a short cross-fade.
5. Hide FlowCapture’s own UI before the shot. The side panel and the highlight box must not appear in screenshots. Toggle a `data-flowcapture-hidden` attribute on the panel’s host element before `captureVisibleTab` and restore it after.
6. Full-page option. For scroll steps and long forms, stitch a full-page image by scrolling and capturing in segments, with a workspace setting to turn it on. Ship after the viewport version is solid.

### Upload and storage (server)

1. Upload the PNG directly to R2 with the presigned PUT that already exists, with `Content-Type: image/png`. Fix the `/objects/` route to send the object’s real content type instead of always `image/png` (tonight it served JPEG bytes labelled PNG).
2. Generate derived sizes on the server with `sharp`, which is already a dependency: `thumb` 320 px wide for the step list, `display` 1600 px wide in WebP for the editor and viewer, and the original PNG for zoom and export. Store the three keys in `steps.metadata.images`.
3. Serve images through signed URLs or a session check on `/objects/`. Tonight any step image opened with no login. Public share pages should mint a time-limited signed URL per image.
4. Keep the old JPEG crops readable for existing guides. Guides captured before this change have no geometry; the viewer shows them as plain images.

### Done when

- A fresh capture on a retina Mac stores a PNG at least 2000 px wide in R2 and a `display` WebP next to it.
- `steps.metadata` holds viewport, rect, clickPoint and scroll for every click, input and scroll step.
- No screenshot shows the FlowCapture panel.
- The step list loads thumbnails under 30 KB each; the editor loads the 1600 px version.

## Phase 2: show exactly where to click

Goal: a reader following a guide never has to hunt. Every step frames the target, zooms toward it, and says in words what it is. All of this is drawn by the viewer from the geometry saved in Phase 1, so it is editable, restyleable, and sharp at any size.

### The step image, layer by layer

Build one React component, `StepFigure`, used by the editor, the shared page, the embed and the PDF export. It renders, bottom to top:

1. The screenshot (the 1600 px `display` version, original on zoom).
2. A dim layer over everything except the target: a semi-transparent dark overlay with a rounded cut-out around `element.rect` plus 12 px. This is the spotlight. It makes the target obvious even on busy pages, and it is what the Scribe-style box lacks.
3. The highlight box: a 2 px brand-colour rounded rectangle on the cut-out edge, with a soft outer glow. Colour and thickness come from workspace branding.
4. A numbered marker at `clickPoint`: a filled circle with the step number, a white ring and a drop shadow. Numbers match the step list, so a reader can scan the list and the image together.
5. For inputs, a text chip anchored under the field: “Type: `jane@acme.com`”, with the typed value already redacted by the redaction service if it matched a sensitive pattern.
6. For keyboard actions, a key cap chip: ⌘ + Enter, Tab, Esc.
7. For scroll steps, a vertical arrow chip at the right edge with the scrolled distance.

### Auto-zoom

The viewer computes a crop window around the target instead of showing the whole viewport when the target is small:

- Target width under 25% of viewport width: zoom to a window 2.5× the target’s size, minimum 40% of the viewport, centred on `clickPoint` and clamped to the image bounds.
- Target between 25% and 60%: zoom to a window that includes the target plus 20% margin.
- Target over 60%, or no rect (scroll, navigate): full viewport.

Show the zoomed window in the main figure and a small inset in the corner that shows the full page with the zoom area outlined, so the reader never loses context. This inset is what fixes “I can see the button but not where it is on the page”. The zoom is animated in the shared viewer: a 400 ms ease from the full frame to the window on step enter. In the PDF export, the zoom is a static crop with the inset.

The editor exposes a zoom slider per step (Off, Auto, Tight) and lets the author drag the crop window. Auto stays the default so nobody has to touch it.

### Cursor and motion

- Draw a cursor glyph at `clickPoint` on hover in the viewer and in the first frame of the animated share page. People read a cursor instantly.
- In the shared viewer, animate the marker with one pulse ring on step enter, then stop. No continuous animation; it reads as cheap.
- Between steps on the share page, cross-fade images and slide the spotlight. Tango feels alive because of this; it costs almost nothing once the layers are separate.

### Words that match the picture

The Claude description for each step should name the element the way the reader sees it: “Click the blue **Save** button at the top right”, not “User clicks the element”. Give the vision prompt the zoomed crop, the full frame, the element’s accessible name, role and nearest heading, and the position in words (top right, left sidebar). Tonight’s capture produced “Click Element” twice; that is a symptom of thin input to the model.

### Done when

- Opening any step shows a dimmed page, a lit target, a numbered marker and a one-line instruction that names the element.
- A small button on a 1440 px page is readable without the reader zooming the browser.
- The highlight colour changes when workspace branding changes, with no re-capture.
- The PDF export shows the same spotlight and zoom as the web viewer.

## Phase 3: a smooth recording experience

Goal: recording feels invisible. The user clicks Start, does their job, clicks Stop, and the guide is already there. Tonight’s run exposed every rough edge in that loop.

### Problems seen tonight

- Steps from other tabs leaked into the guide. Guide #5 contains “Click example@company.com Email Field” and “Click Prompt” that were never part of the example.com flow. The recorder is capturing in tabs the user did not choose, or a stale session resumed. Capture must be scoped to the tab (or tabs) explicitly started, with a visible “Recording this tab” badge, and every other tab ignored.
- Steps arrive out of order. Server logs show order 3, 6, 2, 4, 5, 8, 7 arriving in that sequence. Uploads run in parallel, which is fine, but the order must be assigned on the client at capture time and respected on the server, with a final reorder on Stop.
- Two “Click Element” steps with no useful title. Capture the accessible name, `aria-label`, inner text, placeholder, nearest `<label>` and nearest heading at click time and send them with the step, so the title is good even before Claude runs.
- The first run needed a separate Grant Permissions click. Request `activeTab` and `scripting` on install, and host permission for the current tab on Start, in one prompt.
- Stop sent the user nowhere. On Stop, open the editor for the new guide in the same tab, with a progress bar while descriptions generate.

### What a smooth session looks like

1. Start: one click on the extension icon or the in-app button. A thin brand-colour border appears around the recorded tab and a small floating pill shows the step count and a Stop button. No side panel covering the page by default; the panel is one click away.
2. During: each click shows a 150 ms flash on the target so the user knows it was caught. Typing into one field becomes one step, captured on blur, never per keystroke. Paste, select and keyboard shortcuts become their own step types.
3. Pause: the pill has Pause for parts the user doesn’t want recorded, and an Undo last step button.
4. Navigation: the recorder survives page loads and new tabs opened from the recorded tab (target=\_blank), and asks once whether to follow a new tab.
5. Stop: the extension finishes uploads from its queue in the background (the retry queue in `sync-manager.js` already exists), opens the editor, and the steps appear with placeholder titles that fill in as Claude finishes. Descriptions stream in one by one instead of the guide waiting for all.
6. Failure: if an upload fails, the step keeps a local copy and the editor shows a Retry chip. Nothing is ever lost silently.

### Performance budget

- Click to captured screenshot: under 250 ms, so a fast user never outruns the recorder. Take the shot on pointerdown and defer encoding and upload to the service worker.
- Stop to editor open: under 2 s.
- Stop to all descriptions done for 10 steps: under 15 s, with steps usable before then.
- Extension memory while recording a 50-step flow: under 150 MB. Stream uploads; don’t hold all frames in memory.

### Done when

- A 10-step recording on a slow laptop misses no clicks and captures nothing from other tabs.
- The guide opens by itself on Stop with every step in the order the user acted.
- Every step has a readable title before Claude runs, and a better one after.

## Phase 3b: the recording widget

Goal: the widget is the only part of FlowCapture a user sees while they work, so it carries the whole brand. Today it is a 320 px grey panel with 48×36 px thumbnails of the cropped JPEGs, the system font, and a pulse that loops forever (`extension/content/side-panel.js`). It looks like a settings pane, not like a product that turns clicks into documentation. Rebuild it as a small, confident recording instrument.

### Form: a pill that grows into a tray

1. Idle and recording: a floating pill, 56 px tall, bottom-centre of the page (draggable to any edge, position remembered). It shows the brand mark, a red recording dot, elapsed time, the step count, and three icon buttons: Pause, Undo, Stop. Nothing else. The page stays fully visible.
2. Expanded: clicking the step count slides a tray up from the pill, 360 px wide and at most 60% of the viewport tall, with the live step list. It closes on Esc or by clicking the page. The old full-height side panel goes away; a side panel that covers a third of the screen is the main reason recording feels heavy.
3. On Stop: the pill morphs into a progress card (“Uploading 7 of 8”, then “Writing descriptions”) and then into a success card with a large thumbnail of step 1, the guide title Claude proposes, and two buttons: Open guide, Copy link. This moment is where the product earns trust, so it gets the most care.

### Visual language

- Material: a translucent surface, `backdrop-filter: blur(20px)`, white at 85% on light pages and `#111827` at 85% on dark pages, detected from the page’s background. 16 px radius, a 1 px hairline border at 8% opacity, and a two-layer shadow (a tight 1 px contact shadow plus a soft 24 px ambient one). This reads as premium on top of any website.
- Type: Inter via the extension’s own font file, 13 px body, 11 px labels in uppercase with 0.06 em tracking, tabular numerals for the timer. Never the host page’s font.
- Colour: one accent (FlowCapture violet, `#6366f1`, or the workspace brand colour) used only for the primary action and the active step. Everything else is neutral. Red is reserved for the recording dot and Stop.
- Motion: 180 ms ease-out for state changes, spring for the pill-to-tray expansion, a single 600 ms ripple from the pill when a step is captured, then stillness. Remove the infinite pulse; a UI that moves when nothing happens looks cheap.
- Light and dark follow the page, with a manual override in the popup.

### Step cards in the tray

- Thumbnail 112×70 px, from the full-frame screenshot (Phase 1) with the spotlight and marker drawn on it by the same `StepFigure` logic, so the tray already shows what the guide will look like. Generated in the service worker on an `OffscreenCanvas` at 2× for retina.
- Title in one line, the action chip (Click, Type, Key, Scroll, Navigate) in a tinted pill, page favicon and hostname in 11 px grey.
- Hover reveals Delete and Re-take; click opens a 720 px preview with the full-frame image and the spotlight, where the user can drag the marker if it landed wrong. Fixing a step during recording beats fixing it in the editor.
- New steps slide in at the top with a 200 ms translate and fade; the counter in the pill ticks like a stopwatch.

### The in-page flash

When a click is captured, draw a 2 px accent rectangle around the element for 150 ms with a soft glow, then fade. It confirms the capture, it previews the highlight the reader will see, and it never appears in the screenshot because the shot is taken on pointerdown, before the flash.

### When the widget may appear

Today the content scripts load on every page (`"matches": ["<all_urls>"]`), the panel shows itself on injection, and `TOGGLE_PANEL` is broadcast to every tab, so the panel reappears on every page load and the X only hides it until the next navigation. The rule going forward:

- The widget renders only when this tab is part of an active recording session, or the user opened it on purpose from the popup or the app’s Start button. Injection alone never shows it.
- Closing it is remembered: store `widgetDismissed: true` in `chrome.storage.session` keyed by tab id, and keep it hidden on that tab until the next explicit Start.
- `TOGGLE_PANEL` targets one tab id, never all tabs.
- Content scripts stay registered on `<all_urls>` so recording can start anywhere, but they must be inert until a session begins: no DOM injected, no listeners attached, no network calls. Inject the widget’s host element lazily on Start.
- The `flow-capture.opynn.com` app page is the one exception: there the widget may show its idle state, because that page is where recording is started.

### Popup and first run

- The toolbar popup becomes a 320 px card: signed-in avatar and workspace, a big Start recording button, the last three guides with thumbnails, and Settings. If the user is not signed in, one Sign in button.
- First run after install: a 3-step walkthrough inside the popup (Start, do your task, Stop), then a prompt to record a first guide on the current page. No settings questions before the first recording.

### Build notes

- Keep everything in the Shadow DOM host that already exists, so host-page CSS cannot leak in. Ship Inter as a bundled WOFF2 and load it with `@font-face` inside the shadow root.
- Extract the CSS into `content/widget.css` and inject it as a constructed stylesheet; the inline template strings in `side-panel.js` are hard to design in.
- Detect page darkness once per page from `getComputedStyle(document.body).backgroundColor` luminance.
- Budget: the widget’s first paint under 50 ms after Start; no layout shift on the host page (the pill is `position: fixed`, never in flow).

### Done when

- Recording a flow on three very different sites (a white SaaS app, a dark dashboard, a dense admin page) looks intentional on all three with no visual bugs.
- The tray shows a sharp retina thumbnail with a spotlight for every step within one second of the click.
- The Stop-to-success-card moment is something you would screen-record for the landing page.

Schedule: this lands in week 5 alongside the recorder work in Phase 3, since both touch the same files.

## Phase 4: editor and viewer polish

Goal: the default output is good enough to share untouched, and the editor is for the 10% of cases that need a change. Today the editor has many panels (annotations, redaction, voiceover, translation, comments, assignments, approvals) and a thin core. Invert that.

### Shared viewer first

The shared page is what customers’ customers see, so it is the product. Rebuild `SharedGuidePage` around `StepFigure`:

- A clean document layout: title, a one-paragraph summary written by Claude, estimated time, then steps. Each step is a number, one sentence, and the figure.
- Two modes with a toggle: Document (all steps on one scrolling page, the default for reading and printing) and Walkthrough (one step at a time with keyboard arrows and animated transitions, the default when opened from a link on mobile).
- Loads fast: the 1600 px WebP, lazy below the fold, blur-up placeholder from the thumbnail. Target under 1.5 s to first step on a normal connection.
- Branding: logo, accent colour, and font from workspace settings apply to the spotlight, markers and chips, so a guide looks like the customer’s, not like FlowCapture’s.
- Export: PDF (server-rendered from the same component with Playwright so it matches pixel for pixel), Markdown with images, HTML embed, and copy-to-clipboard as rich text for pasting into Notion, Confluence or Google Docs.

### Editor

- Step list on the left with real thumbnails, drag to reorder (already in `@hello-pangea/dnd`), multi-select to delete or merge.
- Centre: the figure with direct manipulation. Drag the marker to move the click point, drag the box corners to resize the highlight, scroll to zoom. The existing `StepAnnotator` becomes a tool inside this, not a separate panel.
- Right: one inspector panel with tabs Text, Image, Advanced. Text is the title and description with a “Rewrite with AI” button and tone presets. Image is zoom level, highlight style, blur regions. Advanced holds redaction, voiceover, translations, assignments. Collaboration and approvals move to a top-bar menu.
- Merge steps: select two steps and merge into one with two markers (useful for “fill in these three fields”).
- Add a step by hand: upload a screenshot or take one from the extension, for steps that happen outside the browser.
- Autosave with a visible saved state, undo across the whole editor, and keyboard shortcuts for next step, previous step, delete, and merge.

### Retire the annotation toolbar

The floating toolbar (select, circle, rectangle, arrow, text, undo, delete, “N annotations”) solves a problem the product should not have. It asks the user to draw by hand what the capture already knows: where the click was. On today’s small crops it is worse than useless; every new text label lands on the same default spot and stacks (“Click to edit” three times over one button). Remove it as a mode and fold its few real uses into direct manipulation:

- The highlight and marker come free from `StepFigure`. The user never draws them.
- Need to point at a second thing in the same step? Click anywhere on the figure while holding Shift to add a second numbered marker. Drag to move, press Delete to remove.
- Need a callout? Double-click the figure to drop a short note anchored to that point; it renders as a chip with a leader line, never as free-floating text.
- Need to hide something? Drag a rectangle with the Blur tool (one button in the Image tab of the inspector), which also feeds the redaction service.
- Arrows and freehand shapes go away. Nobody draws good arrows; the spotlight and zoom replace them.
- Keep the existing normalized-coordinate storage in `StepAnnotator` for markers, notes and blur regions, so old annotations still render.

Done when a new user can make a step clearer without discovering a drawing mode, and the word “annotation” appears nowhere in the UI.

### Quality bar

- No panel opens by default except the inspector.
- Every control that changes the image shows the change live on the figure.
- The editor loads a 50-step guide in under 2 s with virtualised thumbnails (`@tanstack/react-virtual` is already installed).

### Done when

- A new user shares a guide without opening the editor and the result is something they would send to a customer.
- Changing the click point, zoom or highlight colour takes one drag or one click and is visible immediately.
- PDF export is indistinguishable from the web viewer.

## Phase 5: the layer that disrupts

Phases 1 to 4 make FlowCapture as good as Scribe. These five features make people switch. Each one builds on data FlowCapture already captures (selectors, rects, URLs, typed values) that the incumbents mostly throw away or lock behind enterprise tiers. Pick two for launch; the first two are the strongest.

### 1. Live Guide: the guide runs on the real website

The extension already stores a CSS selector, URL and rect for every step. Replay them: a reader opens a guide, clicks “Guide me”, and the extension walks them through the live site with the same spotlight and marker drawn over the real page, advancing when they perform each action. Tango charges enterprise prices for this (“Tango Guidance”); Scribe does not have it. Build the selector resilience first: store three selectors per step (id or data-testid, aria path, text path) and fall back in order. Measure it: a Live Guide should find the target on 95% of steps a week after recording.

### 2. Guide health: it tells you when the guide is stale

Software changes, and every company’s documentation rots. FlowCapture can re-check a guide: a scheduled headless run (Playwright on the Coolify server) opens each step’s URL, looks for the selector, and compares a fresh screenshot to the stored one. When a button moved or a label changed, the guide owner gets an email with the diff and a one-click “re-capture this step”. Nobody ships this. It turns a one-time tool into a subscription people keep paying for.

### 3. One recording, every format

From one capture produce, with no extra work: the step-by-step guide, a narrated video (the voiceover service exists; add Ken Burns motion over `StepFigure` frames and render with ffmpeg on the server), a GIF for Slack, a slide deck, a one-page PDF cheat sheet, and a chatbot answer (the knowledge base already exists; feed guides into it so support can answer “how do I export a report?” with the exact steps). Guidde sells video alone; Scribe sells documents alone. Selling all of them from one recording is the pitch.

### 4. Capture from anything, not just Chrome

- Upload a screen recording (MP4 or Loom link) and have Claude’s vision split it into steps with screenshots and descriptions. This removes the “install an extension first” barrier for the first guide, which is where most trials die.
- A desktop recorder (Electron or Tauri, using `shared/` and the same upload API) for Excel, SAP, Salesforce desktop and internal apps. The browser-only incumbents cannot document half of what an operations team does.
- Mobile capture later, via screen recording upload.

### 5. The agent-ready layer

Every guide is also a machine-readable procedure: URL, selectors, actions, expected results, exported as JSON and as a Markdown skill file. Teams building browser agents and AI assistants need exactly this training data and have no good way to produce it. Offer an API and an MCP server so an agent can ask “how do I create an invoice in Xero at this company?” and get the verified procedure. Price it as a developer tier. No competitor is positioned for this because none of them kept the geometry and selectors in a clean form.

### Pricing that matches

Free: 10 guides, FlowCapture branding, no Live Guide. Pro ($23 base + $7 a seat, already built): unlimited guides, branding, exports, video. Team: Live Guide, Guide health, SSO. Developer: API and MCP access billed per procedure call. The current Free/Pro model stays; the two new tiers are added once the features exist.

## Bugs found in tonight’s test

Fix these before Phase 1; three of them are under an hour each.

| Bug | Where | Effect | Fix |
| --- | --- | --- | --- |
| `APP_URL` is set to `https://flow-capture.opynn.comhttps://flow-capture.opynn.com` | Coolify env vars (my editing mistake) | VisionService can’t fetch any screenshot, so AI descriptions fail for every step; share and email links are broken | `DONE 19 Dec: set to https://flow-capture.opynn.com and redeployed; verified in the running container` |
| Server fetches its own images through the public URL | `visionService` → `Pfe()` in `dist/index.cjs` | One wrong env var breaks AI for all steps; also a needless round trip through Cloudflare | Read the object straight from R2 with the S3 client, never via `APP_URL` |
| `/objects/` always sends `Content-Type: image/png` | object storage route | JPEG bytes labelled PNG; some exporters and email clients reject them | Store and return the real content type from R2 |
| `/objects/` needs no login | object storage route | Anyone with a URL can open a customer’s screenshot | Session check for workspace members; signed, expiring URLs for public shares |
| Steps from other tabs captured | extension capture scope | Guide #5 has steps from an unrelated page | Scope capture to the started tab; see Phase 3 |
| Steps saved out of order | upload path | Orders 3, 6, 2, 4, 5, 8, 7 arrived in that sequence | Client assigns order at capture; server sorts on Stop |
| Generic titles (“Click Element”) | capture-agent metadata | Unreadable steps until AI runs, and poor AI input | Send accessible name, text, label and nearest heading with each step |
| Nothing happens on Stop | service worker | User is left on the recorded page | Open the editor for the new guide |
| Screenshot crop and ring burned in | `cropScreenshotToElement` | Everything in the “Why it feels dry” section | Phase 1 |

## Order of work and milestones

Six weeks to a product that beats Scribe on output quality, with a shareable milestone at the end of every week. Estimates assume one builder working with Claude Code full time; Phase 5 items are two weeks each after that.

| Week | Work | Shareable result | Gate to pass |
| --- | --- | --- | --- |
| 1 | Bug table above; Phase 1 capture: full frame, geometry in `metadata`, UI hidden from shots | New captures store sharp PNGs with rect and click point | A retina capture is at least 2000 px wide; AI descriptions work again |
| 2 | Phase 1 server: `sharp` derivatives, real content types, signed `/objects/` | Editor and viewer load the 1600 px WebP fast; images need a login | Step list thumbnails under 30 KB; public share images expire |
| 3 | Phase 2 `StepFigure`: spotlight, highlight box, numbered marker, input and key chips | Every step shows a lit target on a dimmed page with a number | A stranger finds the target in under 2 s on a busy page |
| 4 | Phase 2 auto-zoom with inset, cursor, pulse, better vision prompt | Small targets zoom automatically; titles name the element | No “Click Element” titles in a 10-step test; zoom never cuts off the target |
| 5 | Phase 3 recorder: tab scoping, pointerdown capture, ordering, open editor on Stop, streaming descriptions | A clean 10-step recording with no stray steps, in order, open in 2 s | 20 recordings by 3 people with zero missed or stray steps |
| 6 | Phase 4 shared viewer: Document and Walkthrough modes, branding, PDF via Playwright | A guide a customer would send to their customer, untouched | Five people outside the team rate the output above Scribe’s in a blind comparison |
| 7–8 | Phase 5.1 Live Guide | “Guide me” overlay on the real site | 95% selector hit rate a week after recording |
| 9–10 | Phase 5.2 Guide health | Weekly stale-step email with re-capture button | Detects a moved button in a test app within one scheduled run |

Work on the editor polish (Phase 4, editor half) in the gaps; it is not on the critical path because the default output must not need it.

The blind comparison in week 6 is the real gate. Record the same five-step task in Scribe and in FlowCapture, show both to people who have never seen either, and ask which they would send to a colleague. Ship marketing only after FlowCapture wins that.

## Brief for Claude Code

Export this doc as Markdown into the repo as `docs/PRODUCT_PLAN.md`, then start Claude Code in `~/Desktop/coding1/flow-capture` and give it one block at a time, in order. A good opening prompt: “Read docs/PRODUCT\_PLAN.md. Do Block 0 only. Keep `npm run check` and `npm test` green, leave the app deployable, and show me the diff before committing.” When a block is done and deployed through Coolify, move to the next. Each block below is self-contained and names the files involved, so it also works as a checklist if you build parts yourself.

### Block 0: fixes (do first)

```markdown
In the FlowCapture repo:
1. server: visionService must read step images directly from R2 with the S3 client (bucket from R2_BUCKET, key from the step's imageUrl path after /objects/), never by fetching APP_URL + imageUrl. Keep the public-URL path only as a fallback for http(s) imageUrls.
2. server object storage route: store the uploaded object's content type on PUT (the presigned URL request already knows it) and return that content type on GET /objects/*. Never default to image/png.
3. server: GET /objects/* requires a session whose user belongs to the workspace that owns the step, OR a valid signed query token. Add a helper that mints a signed URL (HMAC with SESSION_SECRET, 24h expiry) and use it on share and embed pages.
4. extension content/capture-agent.js: send with every step the element's accessible name, aria-label, visible text (first 80 chars), placeholder, associated <label> text, role, and the text of the nearest preceding heading. Build the fallback title from these on the client: "Click the 'Save' button", "Type in the 'Email' field".
5. extension background/service-worker.js: assign step.order on the client at capture time from a per-session counter; server sorts by order on finalize. On stop, open APP_URL/guides/:id/edit in the recorded tab.
```

### Block 1: full-frame capture

```markdown
Stop cropping screenshots at capture time.
- In extension/background/service-worker.js remove cropScreenshotToElement from the upload path. Upload the captureVisibleTab PNG unchanged (format png). Remove the JPEG re-encode.
- Take the screenshot on pointerdown (capture phase) instead of click so the page is captured before it changes. Keep click for the action record.
- Before captureVisibleTab, hide every FlowCapture UI element (side panel host, highlight box, pill) by toggling a data-flowcapture-hidden attribute; restore after.
- Store in steps.metadata: { viewport: {width, height, dpr}, rect: {top,left,width,height}, clickPoint: {x,y} from the pointer event in CSS px, scroll: {x,y}, action: 'click'|'input'|'key'|'scroll'|'navigate', element: {...the fields from Block 0 item 4}, capturedAt }.
- server: after an upload completes, generate with sharp: thumb (320w, webp q70), display (1600w, webp q82). Store keys as metadata.images = {original, display, thumb}. Add a one-off script to backfill display/thumb for existing steps.
- Keep old guides working: if metadata.rect is absent, the viewer shows the image plain.
Done when a capture on a 2x display stores a PNG >= 2000px wide and the editor loads the 1600px webp.
```

### Block 2: StepFigure

```markdown
Create client/src/components/StepFigure.tsx and use it in GuideEditor, SharedGuidePage, EmbedGuidePage and the PDF export.
Layers, all positioned with normalized coords (rect / viewport) so they scale with the image:
1. <img> display version; original on zoom.
2. Spotlight: an SVG overlay with a dark rgba(15,23,42,0.45) rect and an evenodd cut-out around rect + 12px, 10px radius.
3. Highlight box: 2px stroke in workspace accent colour, 6px outer glow.
4. Numbered marker at clickPoint: 28px circle, accent fill, white 2px ring, drop shadow, step number.
5. Chips: input value chip under the field for action 'input' (use redacted value if redaction flagged it); key-cap chip for 'key'; scroll arrow chip for 'scroll'.
6. Auto-zoom: if rect.width < 0.25 * viewport.width, crop window = max(2.5x rect, 0.4 viewport) centred on clickPoint, clamped; if 0.25-0.6, rect + 20% margin; else full. Render the crop via CSS transform on the image, and show a 160px inset of the full frame with the crop outlined, bottom-right. Props: zoom = 'auto'|'off'|'tight'|{x,y,w,h}.
7. Animate on step enter in the shared viewer: 400ms ease transform to the crop window, one pulse ring on the marker, then static.
Server: update the vision prompt in visionService to receive the zoomed crop + full frame + element fields + position words, and ask for a one-sentence instruction naming the element and its location.
Done when every step shows dimmed page, lit target, numbered marker and a title naming the element.
```

### Block 3: recorder

```markdown
Recording scope and smoothness, in extension/:
- Capture only in tabs explicitly started (store recordedTabIds in session storage); ignore events from any other tab. Show a 3px accent border injected into the recorded tab and a small draggable pill with step count, Pause, Undo last step, Stop. Side panel closed by default.
- Follow new tabs opened from the recorded tab (chrome.tabs.onCreated with openerTabId in recordedTabIds) after a one-time confirm.
- Input steps: one step per field, captured on blur or Enter, with the final value; never per keystroke. Paste and keyboard shortcuts are their own actions.
- Flash the target 150ms on each captured click.
- Performance: screenshot on pointerdown <250ms; encode and upload in the service worker queue (sync-manager.js); never hold more than 3 frames in memory.
- On Stop: finish queue in background, open editor, steps show client titles immediately, Claude descriptions stream in via SSE or polling per step.
- Upload failure keeps a local copy and shows a Retry chip on the step.
Done when 20 recordings by 3 people produce zero missed or stray steps.
```

### Block 3b: recording widget

```markdown
Rebuild the in-page recording UI in extension/content/ (Shadow DOM host stays):
- Replace the 320px full-height side panel with a floating pill (56px tall, bottom-centre, draggable, position saved in chrome.storage.local). Contents: brand mark, red recording dot, mm:ss timer with tabular numerals, step count, and icon buttons Pause, Undo last step, Stop.
- Clicking the step count expands a tray (360px wide, max 60vh) with the step list; Esc or a click on the page closes it.
- Surface: backdrop-filter blur(20px); light = white at 85%, dark = #111827 at 85%, chosen from the host page's body background luminance; 16px radius; 1px border at 8% opacity; shadows 0 1px 2px rgba(0,0,0,.08) and 0 12px 24px rgba(0,0,0,.12).
- Type: bundle Inter as WOFF2 in extension/fonts and load via @font-face inside the shadow root. 13px body, 11px uppercase labels with 0.06em tracking.
- Accent: workspace brand colour if set, else #6366f1, used only for the primary action and active step. Red only for the recording dot and Stop.
- Motion: 180ms ease-out for state changes; spring expansion pill→tray; one 600ms ripple on the pill when a step is captured; delete the infinite pulse animation.
- Step cards: 112x70 thumbnail rendered in the service worker on OffscreenCanvas at 2x from the full-frame screenshot with the spotlight and numbered marker drawn (share the geometry math with StepFigure via shared/figure.js); one-line title; action chip (Click/Type/Key/Scroll/Navigate); favicon + hostname; hover shows Delete and Re-take; click opens a 720px preview where the marker can be dragged to correct clickPoint.
- In-page flash: 2px accent outline + glow around the captured element for 150ms, drawn after the pointerdown screenshot is taken.
- On Stop: pill morphs into a progress card (Uploading n of m → Writing descriptions) then a success card with step 1 thumbnail, the proposed title, Open guide and Copy link.
- Move all CSS to content/widget.css injected as a constructed stylesheet. First paint of the pill under 50ms; zero layout shift on the host page.
- Popup (popup/): 320px card with avatar + workspace, big Start recording, last 3 guides with thumbnails, Settings; a 3-step first-run walkthrough inside the popup.
Done when the widget looks intentional on a white SaaS app, a dark dashboard and a dense admin page, with sharp spotlighted thumbnails within 1s of each click.
```

### Block 4: shared viewer and export

```markdown
Rebuild SharedGuidePage around StepFigure:
- Document mode (default on desktop): title, Claude summary paragraph, estimated time, steps as number + sentence + figure. Walkthrough mode (default on mobile, toggle on desktop): one step at a time, arrow keys, animated transitions.
- Lazy-load images below the fold with blur-up from thumb. Target <1.5s to first step.
- Workspace branding (logo, accent, font) applies to spotlight, marker and chips.
- Exports: PDF rendered server-side with Playwright from the same React component; Markdown with images; HTML embed; copy as rich text.
Done when PDF matches the web viewer and a guide is shareable untouched.
```

### Block 5 (later): Live Guide

```markdown
Store three selectors per step at capture: stable attribute (id/data-testid/name), aria path, text path. Add a 'Guide me' button on shared pages that asks the extension to open step 1's URL and overlay StepFigure's spotlight and marker on the live DOM, advancing when the user performs the action (click on the matched element, input blur, navigation to the next URL). Fall back through selectors in order; if none match, show the screenshot for that step and a 'Can't find it' button. Report hit rate per step to the server for Guide health.
```

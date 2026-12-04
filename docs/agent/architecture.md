# Architecture Reference — obsidian-enhanced-canvas

The deep detail behind the one-line traps in `CLAUDE.md`. Read the section you're
about to touch; you do not need the whole file in context to change one feature.

## Build & entry

Obsidian plugin, `isDesktopOnly: false`. Entry `main.ts` → `main.js` via
`esbuild.config.mjs`. **Obsidian and CodeMirror are externals — never bundle them.**
TypeScript runs with `"strict": true` (`tsconfig.json`) and ESLint uses
`eslint-plugin-obsidianmd` (`0` errors, `0` warnings). Zero `any`, `@ts-ignore`, or
`!` assertions exist in `main.ts`, `Canvas.d.ts`, or `src/`. Canvas internals are
reverse-engineered in `Canvas.d.ts`; extend it and narrow unknown values at runtime
with `src/CanvasUtils.ts` guards (`isRecord`, `isCanvasView`, `parseJsonUnknown`)
plus `Reflect.getPrototypeOf` / `Reflect.apply`.

## `main.ts` — `EnhancedCanvas`

Slim plugin entry wiring feature modules from `onload()`: `loadSettings()` (runs
`sanitizeSettings` and `coreSearchTurnedOn` migration), `checkReleaseNotes()`,
`EnhancedCanvasSettingTab` (`src/SettingsTab.ts`), `toggleCSSClass()`,
`registerPluginCommands()` (commands delegating to `src/CanvasEdges.ts`,
`frontmatterSync.removeAllProperty`, `SendToCanvas`, and `ReleaseNotesModal`),
`frontmatterSync.register()` (`src/FrontmatterSync.ts`), `registerFocusCanvas`,
`registerCanvasExploder()`, `canvasTagImport.register()`,
`new CanvasFind(this).register()`, `imageText.register()` (a no-op unless
`enableImageTextSearch`), `registerCanvasNodeAutoHeightPatcher`,
`registerCanvasDefaultNodeSize`, `registerCalloutImageResize(this)`, and
`registerStackedTabScrollFix(this)`.

`onunload()` sets `this.unloaded = true`, clears `toggleCSSClass(false)` and
`sendToCanvas.clearSelectedCanvas(false)`, and stores `this.frontmatterSync.onUnload()`
in `window.enhancedCanvasCleanup`. `FrontmatterSync.register()` captures and clears
that promise synchronously and awaits it inside `runInitialSync()` on `onLayoutReady()`
before calling `syncAllCanvasProperties(Boolean(pendingCleanup))` (which skips the
metadata cache on reload because it still shows the stripped keys). Without the wait,
a reload leaves random notes with no `canvas` key. Get the live registration/sync
lines with:

```
grep -nE "register[A-Z]\w*\(|syncAllCanvasProperties|ensureCanvasKeyOrder|writeLinkSet" main.ts src/FrontmatterSync.ts src/CanvasEnhancements.ts
```

## Prototype patching (load-bearing)

Uses `monkey-around`'s `around()`. Patching needs a Canvas leaf, so **every patcher
goes through `EnhancedCanvas.registerLazyPatcher(patch)`** — it retries `patch()`
(which returns a success boolean) on `active-leaf-change` / `layout-change` /
`onLayoutReady`, and **detaches the retry listeners after the first success**.
Leaving them attached re-patches and breaks Windows pinned tabs (shipped once,
commits `742646a`, `282fcd3`). Do not hand-roll the retry. Register every uninstaller with
`this.register(...)`.

## Two node concepts — do not mix

Same names, different things (`JsonNodeRef` and the comments in `addProperty`/`removeProperty`, `src/FrontmatterSync.ts`; `main.ts` keeps a thin `addProperty` wrapper delegating to `frontmatterSync` for `SendToCanvas`):

| | Lives in | `.file` is | `.filePath` | Used by |
|---|---|---|---|---|
| **JSON node** | `.canvas` file / `canvasData.nodes` | a path **string** | — | `addProperty`/`removeProperty`/`renameProperty`, any code walking `canvasData.nodes` |
| **Live `CanvasNode`** | `canvas.nodes` | the **`TFile`** | the path string | `addNodeUpdate`/`removeNodeUpdate` |

Before editing anything named `node`, confirm which kind you hold.

## Frontmatter sync (when `settings.enableFrontmatter` is on — `src/FrontmatterSync.ts`)

The plugin writes two things to every referenced note:
1. `canvas: [[<canvas-name>]]`.
2. A property named after each canvas's basename, holding links to edge-connected
   nodes.

Load-bearing rules — all five cause silent user-data loss if broken:

- **Order:** `canvas` must precede the per-canvas properties. Every write path calls
  `ensureCanvasKeyOrder` **inside** its `processFrontMatter` callback (writes race,
  so insertion order alone isn't enough).
- **Debounce:** all edge syncs — both `addEdge`/`edge.update()` (`pendingEdgeUpdates`
  → `flushEdgeUpdates` → `runFlushEdgeUpdates`) AND `removeEdge` (`queueEdgeRemoval`
  → `pendingEdgeRemovals` → `flushEdgeRemovals` → `runFlushEdgeRemovals`) — go
  through 500ms debounced queues, never immediately. Opening a canvas re-adds every
  edge; an immediate sync mid-import sees partial data and strips valid links, and
  debouncing removals (re-checking live `canvas.getData()` connectivity at flush time)
  preserves links on remove-then-readd. Queued removals are keyed by the `.canvas`
  `TFile` at enqueue time (its path and basename follow a rename/move, so the property
  key is read at flush); if the tab now shows another file (or none) at flush, the
  connectivity check reads that `.canvas` file from disk instead (unloading the view
  saved it; a stale read still lists the edge, so it keeps the link — never strips a
  valid one). A read or parse failure skips that canvas only (links kept, the others
  still flush). Skipped if the file was deleted. The auto-link edge patch only queues an
  update when an edge's **endpoints** change (geometry-only `edge.update()` calls are
  ignored via `edgeConnectivity`). `dispose()` cancels both debouncers on unload.
- **Cache is a gate, not a source:** the metadata cache only decides *whether* a
  sync runs (to skip no-op `processFrontMatter` calls). The actual add/remove
  decisions happen inside the callback against the **real** frontmatter, because the
  cache lags right after a write.
- **Match links by basename:** Obsidian rewrites frontmatter links on rename — a
  path prefix to disambiguate same-basename canvases, an alias — so `[[X.canvas]]`
  can become `[[folder/X.canvas|X.canvas]]`. Every comparison goes through
  `canvasLinkBasename`, never string equality, or removal silently leaves the link
  behind and the sweep appends a duplicate. Basename is the identity here anyway:
  the per-canvas property key *is* the canvas basename.
- **Flip before cleanup:** turning `enableFrontmatter` off flips the setting
  *before* the cleanup sweep, and the sweep must ignore the flag (flag-gated
  `removeProperty` would no-op and orphan the properties). Preserve this invariant: `EnhancedCanvasSettingTab.bindFrontmatterToggle`
  (`src/SettingsTab.ts`) sets `enableFrontmatter = false` and saves first (so live
  handlers cannot re-add properties mid-sweep), then awaits
  `frontmatterSync.cleanupCanvasProperties()` (which ignores `enableFrontmatter` and
  strips via `editFrontmatter`, reverting both the setting and toggle to `true` if
  `failedFiles.length > 0`). Mutation functions (`addProperty`, `removeProperty`,
  `renameProperty`, edge syncs) early-return when the setting is off.

`FrontmatterSync.register()` schedules `runInitialSync()` on `workspace.onLayoutReady()`
(unblocking `onload()`), awaiting `pendingCleanup` before `syncAllCanvasProperties`
aggregates desired frontmatter across all `.canvas` files, diffs against the metadata
cache, and does **at most one** `processFrontMatter` write per out-of-date note (zero
when nothing changed — keep it that way).

Batched edge flush: `runFlushEdgeUpdates()` in `src/FrontmatterSync.ts` groups
`pendingEdgeUpdates` by `(canvas, fromFilePath)`, calls `canvas.getData()` once per
canvas (`O(N + E)` maps), and runs at most one `editFrontmatter` per
`(fromFile, canvasName)` while preserving cache-as-gate and real-frontmatter
reconciliation.

## Multi-window

Popped-out Canvas views have their own `Document`. DOM listeners bound to
`activeDocument` at load time only fire in the main window. `registerFocusCanvas`
(`src/CanvasEnhancements.ts`) attaches per-document via `workspace.on('window-open')` +
`iterateAllLeaves` — follow that pattern for any new DOM listener. Popout-safe DOM
helpers in `src/CanvasEnhancements.ts` resolve cross-realm types and timers via
`asElement` (`evt.view?.Element ?? Element`), `nodeEl?.win ?? window`, and
`scroller?.win ?? view.containerEl.win ?? window`. Workspace events fire globally and
are safe.

## `src/` modules

- `CanvasUtils.ts` — shared runtime type guards (`isRecord`, `parseJsonUnknown`,
  `getErrorMessage`, `getFrontmatterRecord`, `isCanvasView`) and Canvas helpers
  (`getActiveCanvas`, `getAnyCanvas`, `selectCanvasNodes`, `generateNonEmbedLink`,
  `createMockEvent`, `stripCanvasExtension`).
- `FrontmatterSync.ts` — `FrontmatterSync` class, `JsonNodeRef`, `frontmatterValueToArray`,
  `writeLinkSet`, `canvasLinkBasename`, `ensureCanvasKeyOrder`, `FileManager` patches
  (`trashFile`, `renameFile`), `Canvas` / `CanvasEdge` patches, debounced add/remove
  edge batching, `onLayoutReady()` deferred initial sync, and `onUnload()` cleanup.
- `CanvasEdges.ts` — pure Canvas edge commands extracted from `main.ts`:
  `createMissingEdgesFromLinks`, `optimizeEdgesBetweenSelectedNodes`, `deleteEdges`
  (skips empty undo entry when nothing changed).
- `CanvasEnhancements.ts` — `registerFocusCanvas` (metadata/search link click zoom),
  `registerCanvasNodeAutoHeightPatcher` (markdown-node `onResizeDblclick` /
  `onResizePointerdown` / `blur` patches with `Set<() => void>` + `WeakMap` timer
  cleanup), `registerCanvasDefaultNodeSize` / `applyDefaultNodeSizeToAllOpenCanvases`
  (skips no-op reassignment on `layout-change`), and `registerStackedTabScrollFix`
  (`isStacked` guard, 200ms settle, rAF scroll listener & teardown).
- `SettingsTab.ts` — `EnhancedCanvasSettingTab`, supporting Obsidian 1.13+
  `getSettingDefinitions()` and `< 1.13` `display()` fallback, frontmatter toggle
  save-before-cleanup + failure revert, dimension validation (`50–5000`, `100–5000`),
  and image-text / OCR engine / core search bindings.
- `CanvasExploder.ts` — file/text node → heading-tree of connected nodes. Supports
  optional auto-resizing leaf cards and realigning tree vertically, and (setting
  `chooseHeadingLevelOnSplit`) a `SuggestModal` to cap the split depth. Layout constants at top.
- `CanvasTagImport.ts` + `AdvancedTagSuggestModal.ts` — import tagged notes into a
  canvas. Tag completion uses Obsidian's `AbstractInputSuggest`, completing the word
  under the cursor.
- `CanvasFind.ts` — "Find in canvas" command + editor-menu item + a `showSearch()` patched
  onto the CanvasView prototype, so core "Search current file" (Mod+F) opens find on a
  canvas (editing a card still gets markdown search). No own hotkey, no conflict. Highlights nodes
  matching a query (`parseTextQuery` in `utils.ts`; selected text is one literal phrase) or linking to a `[[note]]` (links resolved via
  `getFirstLinkpathDest`), dims the rest, `zoomToBbox` to fit. Uses only
  `ec-find-hit` / `ec-find-active` classes — never `node.color`, never writes the file.
  Reads `.md` notes in parallel (`Promise.all` `vault.cachedRead`), prunes closed
  canvases on `layout-change` (`pruneClosedSessions()`), and checks `isConnected`
  after awaits before starting a session.
  Matched text is marked via the CSS Custom Highlight API (`::highlight(ec-find)`, no
  DOM edits); a `MutationObserver` on hit nodes repaints as content lazily mounts.
  A click (not a drag) on empty canvas (`e.target === canvas.wrapperEl`) clears the find.
  A file node's name, note text and OCR text (`plugin.imageText.textOf`, null when that
  feature is off) are matched as one text; image matches are the one DOM edit: `.ec-ocr-box` divs appended to the
  node's `.image-embed`, drawn once per mount (so the observer doesn't loop), removed on clear.
- `OcrTypes.ts` — shared constants (`IMAGE_EXT`, `BATCH`, `PDF_BATCH`,
  `MOBILE_SCAN_DELAY`, `DEVICE_KEY`, `ENGINE_KEY`, `SHARED_*`, `DELTA_BYTES`,
  `PART_BYTES`, `CJK_GAP`, `BLOCK_HINT`, `KIND_LABELS`, `PAGE`), types (`OcrLine`,
  `OcrEntry`, `OcrIndex`, `OcrEngine`, `OcrBlock`, `KillVerdict`, `SharedDevice`,
  `OwnShared`, `FileKind`, `ImageTextResult`, `ImageTextSearchResult`), type guards
  (`isOcrLine`, `isOcrEntry`, `isOcrBlock`), path predicates (`isImageFile`,
  `isImagePath`, `isPdf`, `isIndexedFile`), and `drawOcrBoxes`.
- `NativeOcr.ts` — desktop-only native OCR runner (`NativeOcrRunner`) and crash guard
  (`markerPath`, `readKill`/`writeKill`, `checkMarker`, `clearMarker`, `nodeHostname`).
  `loadNode()` keeps `if (!Platform.isDesktop) return;` as its first statement and
  dynamically imports `fs`, `path`, `os`, `child_process` (emitted as `require()` by
  `esbuild.config.mjs`; keep zero top-level Node imports so mobile never loads them).
  `NativeOcrRunner.run()` spawns `osascript -l JavaScript` with an inline JXA script
  calling Vision.framework (macOS), or `powershell.exe -Command -` (Windows
  PowerShell 5.1; PowerShell 7 can't load WinRT) with `WIN_OCR_SCRIPT` calling
  `Windows.Media.Ocr`: the script goes in on stdin (not `-EncodedCommand`, which
  antivirus/EDR flags) as one `try` statement plus a blank line, with the paths
  embedded as ASCII-escaped JSON (`winOcrScript`); the same JSON shape comes out, and
  `CJK_GAP` removes the space Windows puts between CJK characters. Windows uses the
  user's first zh/ja/ko language (Settings order, `GlobalizationPreferences.Languages`)
  that has OCR, else the first installed zh/ja/ko OCR language, else the first
  user-profile one (one engine reads one language; an English engine drops CJK
  silently). PowerShell is spawned by full path
  (`%SystemRoot%\System32\WindowsPowerShell\v1.0`). Known blocks set `broken` +
  `blockedBy` (even for one image) and the notice names the cause (`BLOCK_HINT`):
  exit 2 = no OCR language, exit 3 = Constrained Language Mode (checked on the
  script's first line), spawn ENOENT = missing, other spawn errors / AMSI text on
  stderr = blocked; the one-by-one retries that pause OCR all exiting nonzero with
  empty stderr and no signal (an EDR kill), or 3 such runs in a row across scans
  (`silentRuns`, for one image per run) = stopped. Image paths of 260+ chars go in as
  `\\?\` / `\\?\UNC\` (`longPath`): PS 5.1 can't open them otherwise without
  LongPathsEnabled. No binary ships.
- `PdfTextReader.ts` — `readPdf()` via Obsidian's pdf.js (`loadPdfJs()`) with typed
  PDF.js interfaces (`PdfJsLib`, `PdfDocumentProxy`, `PdfPageProxy`): reads only the
  embedded text layer (no OCR, so scanned pages stay empty), one line per text line
  (`hasEOL`) as `[text, page]` (1-based) instead of a box, control characters stripped
  via `stripControlChars`. `getDocument` must pass `cMapUrl: '/lib/pdfjs/cmaps/',
  cMapPacked: true` (Obsidian's own PDF view uses it): without it CJK text in CID
  fonts comes out nearly empty. pdf.js replaced macOS PDFKit after a 302-PDF
  comparison (`docs/design-ocr-index-per-device.md` §4). A PDF with a user password
  (`PasswordException`; owner-only passwords open fine) returns `'locked'`.
- `OcrSharedSync.ts` — **Shared image text** (`docs/design-ocr-index-per-device.md`
  §5.4, step A): Obsidian Sync carries only the config folder's top-level `.json`
  files to phones, so each desktop writes its image entries (never PDFs or `pw`) to
  `${configDir}/enhanced-canvas-ocr.<id>.json` (normalized via `normalizePath`; base
  split into `.<id>.1.json`… past `PART_BYTES` = 4 MB UTF-8) and `.<id>.new.json`
  (delta: changed entries + `removed`, against the base as last written). `<id>` is
  `randomId()` in localStorage `enhanced-canvas-ocr-id`; `ownShared()` (first write
  per run) takes a new id when the base's `name` isn't `nodeHostname()` (a copied
  profile). `saveShared()` runs 30 s (`SHARED_DELAY`) after a scan ends or a
  rename/delete (`scheduleShared`), in the `saving` queue, never mid-scan; it writes
  only the delta, merging (new base first, then an empty delta) past `DELTA_BYTES`
  (200 KB) or when a base file is missing/changed; it skips only when the delta body is
  unchanged *and* the file still has the mtime it wrote (so files another device's
  cleanup removed come back). Every device reads the others' files into `remote`
  (`loadShared()`, at enable and in `refresh()`; per device, skipped while the files'
  mtimes are unchanged; a bad read keeps the last one). Search and display go through
  `entryOf()` (own entry if `m` = file mtime, else a matching shared one with the
  latest `writtenAt`, else the latest shared one, else own). Provides
  `removeShared()` (for `SharedCleanupModal`), `deleteOwnFiles()`, `clearAll()`,
  `hasEntry()`, `entryPaths()`, and `waitingForImages()`.
- `ImageTextModals.ts` — owns the UI modals against `ImageTextModalHost`:
  - `ImageTextModal` (vault-wide "Search text in images and PDFs" `SuggestModal` and
    `HoverParent`): same query syntax, scans the whole index for the total, sorts by
    matching lines, numbers them all. Caches `'all'` results by `(query, indexVersion)`
    so tab switches and "Show more" never rescan unchanged index state (rows tolerate
    a file deleted since) and shows `PAGE` = 50; a last "Show more" row (overridden
    `selectSuggestion`, so it doesn't close) adds 50 by redrawing the list, then
    restores the scroll and selects the first new row via private
    `chooser.setSelectedItem`. An All / Images / PDFs filter (reset to All on every
    open) filters cached `'all'` results before paging, and each button shows that
    kind's match count; the row (filter + toggle) is hidden while the query is empty.
    A compact toggle (not remembered) is CSS only (`ec-ocr-compact` hides thumbnails
    and backlinks and keeps one match line with a file-type icon). A canvas backlink
    opens zoomed to the image card; a PDF opens at its first matching page
    (`#page=N`). `drawOcrBoxes` skips PDF lines; PDFs get a file icon instead of a
    thumbnail. Hovering a row triggers `hover-link` with source `search` (so core
    Search's Page preview Mod-key setting applies). Hover Editor keeps popovers open
    while any `body>.modal-container` exists, so the `hoverPopover` setter wraps its
    `shouldShowSelf` to hide this modal's container from that check; `closePopover`
    calls internal `hide()` from `onClose` and every `getSuggestions` call (leaving
    pinned popovers open), and `onClose` runs `undos` (restores `shouldShowSelf`,
    drops `ec-ocr-popover`) so it holds no modal DOM (no `:has`, which the review
    lint flags for performance).
  - `PdfUnlockModal` ("Unlock password-protected PDFs" command, indexing devices
    only): tries a typed password on the target PDF and subsequent locked PDFs;
    `unlockPdf()` stores `pw: 'unlocked'` without storing the password (plaintext in
    this device's index only — the modal warns).
  - `SharedCleanupModal` ("Remove image text from other devices…" command, all
    devices): deletes ticked devices' shared files via `removeShared()`, never
    automatic.
- `ImageTextSearch.ts` — optional orchestrator (`implements ImageTextModalHost`),
  setting `enableImageTextSearch` (default on). Every device indexes: images on
  desktop only (`ImageTextSearch.canReadImages`, Linux included), PDFs everywhere
  (step C, §5.6). Mobile registers Rebuild, Unlock and the vault events like desktop,
  but `readable()` limits its scan to PDFs, and its first scan starts
  `MOBILE_SCAN_DELAY` (10 s) after layout ready; no size limit (an 83 MB PDF read fine
  on iPhone). Everything node-only (crash marker, kill verdict, built-in OCR assets,
  `saveShared`) stays behind `canReadImages`. `refresh()` (run before the modal opens
  and before Find in canvas matches) re-reads only the shared files via `loadShared()`.
  `scan`'s `stale`, `lockedPdfs`, rename/delete and reread stay on `this.index`.
  **Built-in OCR** (`docs/design-builtin-ocr.md`): `engine` picks the image OCR per
  batch — macOS `'system'`, Linux `'builtin'`, Windows whatever the device-local key
  `ENGINE_KEY` (`enhanced-canvas-ocr-engine`, `app.saveLocalStorage`, never
  `data.json`) says — empty (`storedEngine` null) = the default, `'builtin'`, also for
  devices updated from a build that only had Windows OCR (no migration to
  `'system'`): PowerShell starts only once the user picks Windows OCR.
  `removeBuiltin()` leaves the key alone: the built-in OCR offers the download again,
  a Windows OCR user stays on Windows OCR. An empty key with `'system'` in `readBy`
  becomes `'builtin'` through `setEngine()` in `scan()`, just before the built-in
  OCR's first batch. The key is set by the "OCR engine" setting (Windows only,
  `canChooseEngine`) or the paused notice's "Use built-in OCR" button (`setEngine()`,
  which bumps `gen`, so a running batch is dropped, not failed, and the scan
  restarts). `setEngine()` also drops images from `failed` (the other engine may read
  them; PDF failures stay, no OCR) and, if another engine read images on this device
  (`readBy` in `DEVICE_KEY`; builds before it kept one `readImage` flag, which
  `loadDevice()` reads as the stored engine, or Windows OCR with none stored) and
  images are indexed, `offerReread()` shows one notice (replacing a previous one)
  whose button runs `rereadImages()`: every indexed image goes in the device-local
  `reread` set (`DEVICE_KEY`; never `m` in the synced index, or every other device
  would re-read too), which `stale()` treats as stale; a read removes it (success
  replaces the text, failure keeps the old text and goes in `failed`). Rebuild clears
  `reread`. Built-in without its files (`OcrAssets.ready()`): the scan leaves images
  out (not failed; PDFs go on) and `offerDownload()` shows a Download notice once per
  run; never falls back to the system OCR.
  `BuiltinOcr.ts` runs PaddleOCR (PP-OCRv6 small, onnxruntime-web, single thread) in a
  classic Worker started from a Blob URL; the worker source is `src/ocr-worker.js`,
  bundled to a string against `onnxruntime-web/webgpu` by the `ocr-worker-source`
  virtual module (`esbuild.config.mjs`). It is `.js` because tsc
  (`moduleResolution: "node"`) can't resolve `ppu-paddle-ocr/web`; don't make it
  `.ts`. The asyncify `.wasm` is **not** in `main.js` (only its JS glue is, inside the
  worker source): it is downloaded with the models (`docs/design-builtin-ocr.md`,
  decision 4), and `esbuild.config.mjs` fails the build unless `node_modules`' `.wasm`
  has the SHA-256 listed in `OcrAssets.ts` (glue and `.wasm` must be the same
  onnxruntime-web version). `OcrAssets.ts` fetches `det.onnx`, `rec.onnx`, `dict.txt`,
  `ort-wasm-simd-threaded.asyncify.wasm` from this repo's GitHub release
  `ocr-assets-1` with `requestUrl` (fetch hits CORS), checks the SHA-256 constants
  before storing, and keeps them in IndexedDB `enhanced-canvas-ocr-assets` (key
  `<tag>/<name>`, no vault id; outside the vault so sync doesn't carry 60 MB; `load()`
  returns fresh buffers, which the worker takes by transfer). Resumes per file (so a
  device that has the models fetches only a file added later), verifies only on write,
  one `download()` at a time; `clear()` (command "Remove downloaded built-in OCR
  files") deletes the database (the engine key stays). `missingBytes` (as of the last
  `ready()`) lets `offerDownload()` say how much is left when an update added a file.
  A new model or onnxruntime version needs a new tag (and `scripts/fetch-ocr-assets.mjs`
  prepares the files; the maintainer uploads them). The worker tries WebGPU
  (`['webgpu', 'wasm']`) unless `navigator.gpu` is missing (then `['wasm']`); the log
  line ends with `ep=...`; after two GPU worker failures in a row (init, or the
  timeout/"restarting the worker" path) it uses WASM until Obsidian restarts; a GPU
  init failure is retried at once, so one failing start falls through to WASM within
  the same `read()`. Batches are `builtin.batchSize`: 50 on WebGPU, 10 on WASM (~7 s
  per image). Traps in the worker: clear `ort.env.wasm.wasmPaths` before
  `initialize()` (else onnxruntime imports its glue from jsDelivr); use
  `strategy: 'per-box'` (per-line drops vertical margin text); `.ort` models fail on
  WebGPU (no NHWC Conv kernel) and the library falls back to WASM silently, so only
  `.onnx`; the library creates both sessions in parallel and WebGPU refuses the second,
  so the worker serializes `InferenceSession.create`; `powerPreference` is ignored on
  Windows. `BuiltinOcr.ts` uses no Node modules and only `import type { OcrLine }`
  from `./OcrTypes` (`OcrAssets.ts` has no import from `ImageTextSearch.ts` or
  `OcrTypes.ts`), so `CJK_GAP` is applied in `ocrImages()`.
  **PDF indexing & lifecycle:** PDFs are indexed via `readPdf()` (`PdfTextReader.ts`).
  Locked PDFs (`'locked'`) are indexed as `{l: [], pw: 'locked'}`; the scan never
  prompts, ending with one notice linking to `PdfUnlockModal`. `rebuild()` keeps
  `unlocked` entries; a PDF changed since is re-read by the scan and locked again.
  Earlier builds indexed locked PDFs as plain `[]`: the first scan re-reads empty PDF
  entries once (`pdfLockChecked`, device-local). Index
  `{path: {m: mtime, l: [[text,x,y,w,h] | [text,page]], pw?}}` lives in IndexedDB
  `enhanced-canvas-ocr-<app.appId>` (`src/OcrIndexStore.ts`; `appId` defaults to
  `'default'`; store `entries`, key = path; store `meta` holds `migrated`), never in
  the vault or `data.json` (it's ~100 MB): per device, not synced. `load()` awaits
  `this.saving` first, opens `OcrIndexStore`, and reads it once (`loaded`; stays in
  memory across disable/enable). `put()` marks the path in `dirty`; `save()` writes
  dirty paths in one transaction and puts them back if it fails; `rebuild()` sets
  `clearStore` (the save empties the store first). IndexedDB unavailable → `store`
  null, memory only for the run. `migrate()` (§5.7) guards `this.plugin.manifest.dir`
  and normalizes paths (`normalizePath`), importing `<plugin dir>/ocr-index/*.json`
  and `ocr-index.json` once per database (mobile keeps only PDFs whose `m` = file
  mtime, checked after layout ready), recording `migrated` in the same transaction,
  and only if every file read; `loaded` is set only after it, so an import cut short
  by a turn-off reruns. Turning the setting off (`turnOff()`, from `SettingsTab.ts`)
  calls `disable()`, then inside `this.saving` deletes IndexedDB, clears `DEVICE_KEY`,
  clears `BuiltinOcr.assets` (unless downloading), calls `shared.deleteOwnFiles()` and
  `shared.clearAll()`, clears `failed`, `reread`, `readBy`, `broken`, `blockedBy`,
  `native.silentRuns`, `pdfLockChecked`, and bumps `indexVersion` (keeping
  `ENGINE_KEY`, `SHARED_ID_KEY`, and the kill verdict). `disable()` stops OCR,
  unregisters commands/ribbon/events, clears `scanTimer`, `mobileScanTimer`, and
  `shared.clearTimer()`, clears the native crash marker, and chains
  `store?.close()` + `loaded = false` onto `this.saving` (the index stays on disk). Vault `create`
  and `modify` trigger a 400ms debounced `scan()` (`scheduleScan()`); `delete` and
  `rename` call `save()` immediately (not debounced: mobile has no `beforeunload`, so
  an app kill inside a debounce window loses e.g. an unlocked PDF's text) and
  `scheduleShared()`. Rescans files whose mtime changed, 50 images per run (10 on
  built-in WASM; at most `PDF_BATCH` = 5 PDFs per batch). A failed OCR run retries one
  image at a time; persistent failures go in `failed` (in `DEVICE_KEY` alongside
  `reread`, `readBy`, `broken`, `blockedBy`). Failure of all `ALWAYS_DECODABLE`
  images when `!readBy.has(engine)`, or 3 whole single-retry runs, pauses image OCR
  (`broken` / `builtinBroken`) until Rebuild; `noticePaused()` shows once per run.
  **Crash guard** (`docs/design-ocr-consent-and-crash-guard.md` B): `NativeOcrRunner.run()`
  writes a per-vault marker (`os.tmpdir()`, named by `app.appId`) with sync fs before
  spawn and removes it `MARKER_LINGER` (10 s) after exit; `disable()`, workspace
  `quit`, and `window` `beforeunload` remove it at once. A leftover marker found by
  `enable()` (`checkMarker()`) is recorded in device-wide `ocr-killed.json`
  (`%LOCALAPPDATA%` / Application Support), mirrored by `applyKill()` into `broken` +
  `blockedBy: 'killed'`; `allowSystemAgain()` restores `continued: true` (and
  switches engine to `'system'` if needed). Excluded files (`metadataCache.isUserIgnored`)
  are skipped and pruned. Index changes must go through `put()` and writes through
  `save()`, which serializes and coalesces them — never write the database directly.
  `search()` filters text before calling `vault.getAbstractFileByPath` (skipping file
  lookups on non-matching entries).
  Setting `imageTextInCoreSearch` (on by default since 1.0.41; `loadSettings()` turns
  it on once for users with the old `false` saved, guarded by `coreSearchTurnedOn`;
  `setCoreSearch()` reruns open searches; the lazy patcher reruns them once patched):
  wraps search view `startSearch`, result list `addResult`, and query prototype
  `match` — handing image/PDF OCR text in as a note (`Object.create(file)` with
  `extension: 'md'`) and inserting `.ec-search-thumb` `<img>` after `selfEl`.
  `startSearch` calls `refresh()` at most once per `CORE_SEARCH_REFRESH_MS` (30 s),
  so other devices' synced text can take up to 30 s to show in core search.
- `OcrIndexStore.ts` — IndexedDB wrapper for `ImageTextSearch`'s index: `open`,
  `close`, `readAll` (a cursor, not `getAll()`, which returns the ~100 MB store in
  one IPC message), one-transaction `write(puts, dels, {clear, migrated})`, `delete`,
  `indexDbName`. Keeps one connection; `onversionchange` closes it so a delete isn't
  blocked.
- `CalloutImageResize.ts` — workaround for core (1.14.4): images inside a Live Preview
  callout widget (`.cm-callout`) get no resize corner, and any click selects the callout
  source. A markdown post-processor tags image `.internal-embed`s with `interactive-child`
  (core's click handler skips those) and adds a `.image-resize-corner` on hover; on drag end
  (coalesced via `requestAnimationFrame` on `pointermove`, cancelled on `pointerup` /
  `pointercancel`) it rewrites `|width` in the source, matching DOM image ↔ source
  embed by order (bails if counts differ). Applies to all markdown editors, not just
  canvas; desktop only. Remove when core supports it.
- `SendToCanvas.ts` — "Send to Canvas" via `FuzzySuggestModal`; `selectedCanvas` is
  in-memory only. Uses `canvas.setData` for open canvases and atomic `vault.process`
  (with `\t` indentation) for closed `.canvas` files.
- `settings.ts` — `EnhancedCanvasSettings` + `DEFAULT_SETTINGS`. Settings UI lives
  in `src/SettingsTab.ts` (`EnhancedCanvasSettingTab`).
- `utils.ts` — `isVersionNewer` (semver), `randomId` (uses `crypto.getRandomValues`
  — prefer over `Math.random()`), tag query parsing (`parseTagQuery`,
  `matchesTagQuery` which extracts and normalizes file tags once per file before
  iterating `OR` groups), and the text query shared by Find in canvas and image
  search: `parseTextQuery` (Obsidian syntax: words AND, uppercase `OR`, `"phrase"`),
  `matchesTextQuery`, `queryTerms`, `normalizeText` (NFKC + lowercase).
- `ReleaseNotesModal.ts` + `releaseNotesData.ts` — first-run / version-bump modal
  (what's new + feature guide, also opened by the "Show feature guide" command),
  gated by `showReleaseNotes` / `previousRelease`.

## CSS

`styles.css` ships with the plugin. Rules live behind body class
`enhanced-canvas-enabled`, toggled by `toggleCSSClass` from `settings.enableCustomCSS`.
Hides the metadata container in markdown embeds inside Canvas nodes. The
`ec-find-*` rules (find in canvas) and `ec-ocr-*` rules (image text search) are unscoped — only `CanvasFind` / `ImageTextSearch` add those classes. `.enhanced-canvas-callout-image` (unscoped) positions
the callout image resize corner.

## Release process

1. Bump `version` in `manifest.json`.
2. In `src/releaseNotesData.ts`: replace `whatsNew` with this release's user-facing
   features (skip fixes and refactors). When a feature ships, add an entry to
   `featureGuide`: what it does, where to find it (menu/command), related settings.
   **Both are a how-to for users, not a changelog**: each bullet tells the user what to
   click, run or set to use the feature. Leave out engine/library names, internals,
   "X now does Y" comparisons, and "nothing changes for Z" lines.
   Updates show `whatsNew` + `featureGuide`; first install shows `featureGuide`;
   the "Show feature guide" command reopens the update view.
3. Commit as `update manifest.json to <version>`.
4. Push `master` (ask first).
5. Publish (ask first; it ships to every user): `npm run build` (production
   `main.js`, no sourcemap — the dev build must not ship), then
   `gh release create <version> main.js manifest.json styles.css --title <version> --notes "<what's new>"`.
   The tag is the bare version (no `v`) and must equal `manifest.json`'s `version`.

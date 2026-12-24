# CLAUDE.md

Obsidian plugin (Enhanced Canvas). This file is the always-loaded map + traps.
Deep detail lives in `docs/agent/`; read the relevant one when you're in that code.

> Keep this file short (routing + traps only). Long prose belongs in
> `docs/agent/architecture.md`. Any edit here must be mirrored into `AGENTS.md`
> (they are kept byte-identical for Codex). Update rules: `docs/agent/maintenance.md`.

## Commands

- `npm run dev` — esbuild watch → `main.js` (inline sourcemap). **Default.** Reload
  the plugin in Obsidian to pick up changes.
- `npx tsc --noEmit` — the **only** correctness gate (`"strict": true` in
  `tsconfig.json`). esbuild ignores type errors, so a green `dev` build proves
  nothing. Run this after edits.
- `npm run build` exists but isn't in the maintainer's flow — don't run unless asked.
- `npm run lint` — Obsidian's review rules (`eslint-plugin-obsidianmd`), passes
  clean (`0` errors, `0` warnings; no remaining `no-unsafe-*` findings). Run after
  edits and before a release.
- `npm test` — `node:test` suite (Node 21+) for the frontmatter-sync invariants only
  (`tests/`, fake Obsidian API). Run after touching `src/FrontmatterSync.ts` or the
  frontmatter toggle. No CI; other behavior is only observable by reloading in Obsidian.

## Mental model

- Entry `main.ts` (slim `EnhancedCanvas` entry wiring `src/` feature modules) →
  `main.js`. Features register from `onload()` via `register*` helpers and module
  `.register()` methods. Obsidian & CodeMirror are externals — never bundle.
- Canvas internals are reverse-engineered in `Canvas.d.ts`; extend it and narrow
  with `src/CanvasUtils.ts` runtime guards rather than using `any`.
- Full architecture, module catalog, and the frontmatter-sync mechanics:
  **`docs/agent/architecture.md`**.

## Traps (each has wrecked this repo before — details in architecture.md)

- **Two `node` concepts.** JSON node `node.file` = path **string**; live `CanvasNode`
  `node.file` = **TFile** (`node.filePath` is its string). Same name, different type —
  confirm which you hold before editing anything named `node`. (`JsonNodeRef` in
  `src/FrontmatterSync.ts`)
- **Never hand-roll a patcher retry.** All prototype patches go through
  `registerLazyPatcher`; it detaches its retry listeners on success. Hand-rolling and
  leaving them attached re-patches and broke Windows pinned tabs (commits `742646a`, `282fcd3`).
  Register uninstallers with `this.register(...)`.
- **Frontmatter sync writes user notes — 5 invariants, all silent-data-loss if broken**
  (implemented in `src/FrontmatterSync.ts`; toggle handler in `src/SettingsTab.ts`):
  turning off flips `enableFrontmatter = false` *before* cleanup (`SettingsTab` flips
  it first so live handlers cannot re-add properties
  mid-sweep, then calls `cleanupCanvasProperties()`, which ignores the flag and
  reverts to `true` if `failedFiles.length > 0`, while `removeProperty` and edge
  syncs early-return when off); `canvas` key precedes per-canvas keys
  (`ensureCanvasKeyOrder` in every write callback); all edge syncs (`addEdge` /
  `edge.update()` and `removeEdge`) go through debounced queues (never immediate —
  mid-import strips valid links); the metadata cache only gates *whether* a sync
  runs, decisions read real frontmatter in the callback; canvas links are matched
  via `canvasLinkBasename`, never string equality (Obsidian rewrites them on rename).
  Mutation fns early-return when the setting is off.
- **Release notes (`src/releaseNotesData.ts`) are a how-to, not a changelog.** Users
  see them in a modal after updating: say what to click/run/set to use the feature;
  no internals or "what changed" prose. Rules: architecture.md → Release process.
- **New DOM listener?** Attach per-document (popped-out windows have their own
  `Document`) — follow `registerFocusCanvas` (`src/CanvasEnhancements.ts`). Workspace
  events are global and safe.

## Conventions

Zero `any` / `@ts-ignore` / `!` assertions: extend `Canvas.d.ts` and use
`src/CanvasUtils.ts` runtime guards + `Reflect.getPrototypeOf` / `Reflect.apply`
for Canvas internals. `randomId` in `src/utils.ts` over `Math.random()`.

## Working here — agent governance

Project-specific working notes are in `docs/agent/`:

- `diagnosis.md` — what wastes tokens / breaks in *this* repo (read once per new session).
- `judgment.md` — what "done" means here (tsc + Obsidian reload; tests cover frontmatter sync only).
- `maintenance.md` — how to safely update these docs and CLAUDE.md.

Design records: `docs/design-ocr-index-per-device.md` (image/PDF text index; step 2
— sync and storage location — is decided; steps A (images sync via
per-device files in the config folder's top level), B (local index in IndexedDB) and C (PDFs read on every device) are implemented); `docs/design-builtin-ocr.md` (built-in
PaddleOCR engine: decisions, verified facts, worker traps, open questions).

## Keeping this current

When a change alters a `register*` method, a `src/` module, a load-bearing invariant,
a settings key, or a fact stated here or in `docs/agent/architecture.md`, update the
doc in the **same change** (and mirror CLAUDE.md ↔ AGENTS.md). Stale guidance is worse
than none.

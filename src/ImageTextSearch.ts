import { App, EventRef, Notice, normalizePath, Platform, TAbstractFile, TFile } from 'obsidian';
import { around } from 'monkey-around';

import type EnhancedCanvas from '../main';
import { isRecord, parseJsonUnknown } from './CanvasUtils';
import { matchesTextQuery, normalizeText, parseTextQuery, queryTerms } from './utils';
import { BuiltinOcr } from './BuiltinOcr';
import { ASSETS_BYTES, DownloadResult } from './OcrAssets';
import { OcrIndexStore, indexDbName } from './OcrIndexStore';
import {
    ALWAYS_DECODABLE,
    BATCH,
    BLOCK_HINT,
    CJK_GAP,
    DEVICE_KEY,
    ENGINE_KEY,
    FileKind,
    ImageTextResult,
    ImageTextSearchResult,
    isImageFile,
    isIndexedFile,
    isOcrBlock,
    toOcrEntry,
    isPdf,
    MB,
    MOBILE_SCAN_DELAY,
    NEEDS_CODEC,
    OcrBlock,
    OcrEngine,
    OcrEntry,
    OcrIndex,
    OcrLine,
    PDF_BATCH,
    SharedDevice,
} from './OcrTypes';
import { loadNode, NativeOcrRunner, readKill, writeKill } from './NativeOcr';
import { readPdf } from './PdfTextReader';
import { OcrSharedSync } from './OcrSharedSync';
import { ImageTextModal, ImageTextModalHost, PdfUnlockModal, SharedCleanupModal } from './ImageTextModals';

export type { OcrEngine, OcrLine } from './OcrTypes';
export { drawOcrBoxes, isImageFile } from './OcrTypes';

const COMMAND_ID = 'search-image-text';
const CLEAN_SHARED_ID = 'remove-other-devices-image-text';
const REBUILD_ID = 'rebuild-image-text-index';
const UNLOCK_ID = 'unlock-pdfs-for-text-search';
const REMOVE_BUILTIN_ID = 'remove-builtin-ocr-files';
const SCAN_DEBOUNCE_MS = 400;
const CORE_SEARCH_REFRESH_MS = 30_000;

const DOWNLOAD_FAILED: Record<Exclude<DownloadResult, 'ok'>, string> = {
    network: 'Couldn\'t download built-in OCR. Check your connection, or your network may block github.com.',
    hash: 'The downloaded built-in OCR file didn\'t match. It may have been altered or cut off.',
    storage: 'Couldn\'t save the built-in OCR files (storage may be full).',
};

interface SearchResultItem {
    selfEl?: HTMLElement;
}
type AddResultFn = (this: unknown, file: TFile, result: unknown, content: string, ...rest: unknown[]) => SearchResultItem | undefined;
interface SearchDomProto {
    addResult: AddResultFn;
}
interface SearchViewInternals {
    getQuery?(): string;
    searchQuery: object | null;
    startSearch?: StartSearchFn;
    dom?: { addResult?: AddResultFn };
}
type StartSearchFn = (this: SearchViewInternals, ...args: unknown[]) => unknown;
interface SearchViewProto {
    startSearch: StartSearchFn;
}
type MatchFn = (this: unknown, file: TFile, content: string) => unknown;
interface SearchQueryProto {
    match: MatchFn;
}

const isCoreSearchView = (v: unknown): v is { getQuery?(): string; searchQuery: unknown; startSearch?(): void } =>
    isRecord(v) && typeof v.getQuery === 'function' && typeof v.startSearch === 'function';
const isSearchView = (v: unknown): v is SearchViewInternals =>
    isRecord(v) && typeof v.startSearch === 'function' && isRecord(v.dom) && typeof v.dom.addResult === 'function';
const isSearchDomProto = (v: unknown): v is SearchDomProto => isRecord(v) && typeof v.addResult === 'function';
const isSearchViewProto = (v: unknown): v is SearchViewProto => isRecord(v) && typeof v.startSearch === 'function';
const isSearchQueryProto = (v: unknown): v is SearchQueryProto => isRecord(v) && typeof v.match === 'function';

/**
 * Optional: on desktop, OCR every vault image into this device's index in IndexedDB (no notes are
 * created): macOS Vision, Windows OCR, or the built-in OCR (Linux, or Windows by choice); on every
 * device, a vault-wide "Search text in images and PDFs" modal and image matches for Find in canvas.
 */
export class ImageTextSearch implements ImageTextModalHost {
    /** What this device read (and what the old ocr-index folder brought in once), kept in IndexedDB. Searches go through entryOf(). */
    index: OcrIndex = {};
    private indexVersion = 0;
    private store: OcrIndexStore<OcrEntry> | null = null; // null: not opened, or IndexedDB unavailable (memory only this run)
    private loaded = false; // `index` holds the database's entries; it stays in memory across disable/enable
    private migrating = false; // the next save records that the old ocr-index was imported
    private rebuilding = false; // rebuild() emptied the index and its scan hasn't started
    private enabled = false;
    private refs: EventRef[] = [];
    private ribbon: HTMLElement | null = null;
    private scanning = false;
    private rescan = false;
    private gen = 0; // bumped by disable(), so a scan can tell its OCR process was killed on purpose
    private failed = new Map<string, number>(); // path → mtime this device couldn't read
    private reread = new Set<string>();
    private rereadNotice: Notice | null = null; // the open "read again" offer, replaced by the next engine switch
    private readBy = new Set<OcrEngine>();
    private broken = false;
    private blockedBy: OcrBlock | null = null; // the known reason for `broken`, shown in the notice
    private builtinBroken = false; // same for the built-in OCR, for this run only
    private blockNoticed = false; // the "reading images is paused" notice was shown this run (at most once)
    private offerNoticed = false; // the built-in OCR download offer was shown, or a download started, this run
    private pdfLockChecked = false; // earlier builds indexed a locked PDF as empty: the first scan re-reads empty PDFs once
    private saving: Promise<void> = Promise.resolve();
    private saveQueued = false;
    private dirty = new Set<string>(); // paths changed since the last save
    private clearStore = false; // rebuild(): the next save empties the database first
    private scanTimer: number | null = null;
    private mobileScanTimer: number | null = null;
    private builtin = new BuiltinOcr(this.plugin);
    private native = new NativeOcrRunner();
    private shared = new OcrSharedSync(this.plugin.app, {
        isEnabled: () => this.enabled,
        isScanning: () => this.scanning,
        isRebuilding: () => this.rebuilding,
        inCoreSearch: () => this.inCoreSearch,
        getIndex: () => this.index,
        queueWrite: (fn) => { this.saving = this.saving.then(fn); },
        onMutate: () => { this.indexVersion++; },
        setCoreSearch: () => this.setCoreSearch(),
    });

    constructor(readonly plugin: EnhancedCanvas) {}

    get app(): App { return this.plugin.app; }
    get remote(): Map<string, SharedDevice> { return this.shared.remote; }
    get remoteDevices(): ReadonlyMap<string, SharedDevice> { return this.shared.remote; }
    get version(): number { return this.indexVersion; }

    /** Desktop reads images and PDFs; mobile reads only PDFs (pdf.js runs there too) and gets image text from the shared files. */
    static get canReadImages() { return Platform.isDesktop; }

    /** A file this device reads into its own index. */
    private static readable(f: TAbstractFile | null): f is TFile {
        return ImageTextSearch.canReadImages ? isIndexedFile(f) : f instanceof TFile && isPdf(f);
    }

    /** The engine choice is offered only on Windows: macOS always uses Vision, Linux always the built-in OCR. */
    static get canChooseEngine() { return Platform.isWin && Platform.isDesktop; }

    /** What ENGINE_KEY holds; null = never chosen on this device. */
    private get storedEngine(): OcrEngine | null {
        const v: unknown = this.plugin.app.loadLocalStorage(ENGINE_KEY);
        return v === 'builtin' || v === 'system' ? v : null;
    }

    /** Which OCR reads images on this device (docs/design-builtin-ocr.md, decision 5). */
    get engine(): OcrEngine {
        if (Platform.isMacOS) return 'system';
        if (!Platform.isWin) return 'builtin';
        return this.storedEngine ?? 'builtin';
    }

    /** The current engine failed as a whole: images wait (PDFs go on). */
    private get paused() { return this.engine === 'builtin' ? this.builtinBroken : this.broken; }

    private pause() {
        if (this.engine === 'builtin') this.builtinBroken = true;
        else this.broken = true;
    }

    get isEnabled() { return this.enabled; }
    /** True while images are still being read, so a search may miss some. */
    get isIndexing() { return this.scanning; }
    get waitingForImages() { return this.shared.waitingForImages(this.index); }

    /** The only way to change one entry: it marks the path for the next save. */
    private put(path: string, entry?: OcrEntry) {
        if (entry) this.index[path] = entry; else delete this.index[path];
        this.dirty.add(path);
        this.indexVersion++;
    }

    private scheduleScan() {
        if (!this.enabled) return;
        if (this.scanTimer !== null) window.clearTimeout(this.scanTimer);
        this.scanTimer = window.setTimeout(() => {
            this.scanTimer = null;
            if (this.enabled) void this.scan();
        }, SCAN_DEBOUNCE_MS);
    }

    register() {
        void loadNode(); // early, so settings' systemKilled and the quit handler work with the feature off
        this.plugin.register(() => this.disable());
        this.plugin.registerEvent(this.plugin.app.workspace.on('quit', () => this.native.clearMarker(this.appId)));
        this.plugin.registerDomEvent(window, 'beforeunload', () => this.native.clearMarker(this.appId));
        this.plugin.registerLazyPatcher(() => this.patchCoreSearch());
        if (this.plugin.settings.enableImageTextSearch) void this.enable();
    }

    get inCoreSearch() { return this.enabled && this.plugin.settings.imageTextInCoreSearch; }

    private open = () => void this.refresh().then(() => { if (this.enabled) new ImageTextModal(this).open(); });

    /** Reruns open core searches, so image results follow imageTextInCoreSearch. */
    setCoreSearch() {
        for (const leaf of this.plugin.app.workspace.getLeavesOfType('search')) {
            if (!isCoreSearchView(leaf.view)) continue;
            if (!leaf.view.getQuery?.()) continue;
            leaf.view.searchQuery = null; // else the same query only rechecks files the last run matched
            leaf.view.startSearch?.();
        }
    }

    private patchCoreSearch() {
        let view: SearchViewInternals | null = null;
        for (const leaf of this.plugin.app.workspace.getLeavesOfType('search')) {
            if (isSearchView(leaf.view)) { view = leaf.view; break; }
        }
        if (!view?.dom) return false;
        const domProto = Reflect.getPrototypeOf(view.dom);
        const viewProto = Reflect.getPrototypeOf(view);
        if (!isSearchDomProto(domProto) || !isSearchViewProto(viewProto)) return false;

        const joinedCache = new WeakMap<OcrLine[], string>();
        const ocr = (f: TFile) => {
            const l = this.inCoreSearch && isIndexedFile(f) ? this.entryOf(f.path, f)?.l : undefined;
            if (!l) return null;
            let text = joinedCache.get(l);
            if (text === undefined) joinedCache.set(l, text = l.map((x) => x[0]).join('\n'));
            return text;
        };
        const { plugin } = this;
        const active = () => this.inCoreSearch;
        let lastRefresh = 0;
        // ponytail: other devices' synced text can lag up to 30 s in core search; refresh on sync events if that matters
        const refresh = () => {
            if (!active()) return;
            const now = Date.now();
            if (now - lastRefresh < CORE_SEARCH_REFRESH_MS) return;
            lastRefresh = now;
            void this.refresh();
        };

        plugin.register(around(domProto, {
            addResult: (next) => function (this: unknown, file: TFile, result: unknown, content: string, ...rest: unknown[]) {
                const t = ocr(file);
                const item = Reflect.apply(next, this, [file, result, t ?? content, ...rest]);
                if (t !== null && isImageFile(file) && item?.selfEl?.instanceOf(HTMLElement) && !item.selfEl.nextElementSibling?.matches('.ec-search-thumb')) {
                    item.selfEl.after(createEl('img', {
                        cls: 'ec-search-thumb', attr: { src: plugin.app.vault.getResourcePath(file), loading: 'lazy' },
                    }));
                }
                return item;
            },
        }));

        let queryPatched = false;
        plugin.register(around(viewProto, {
            startSearch: (next) => function (this: SearchViewInternals, ...args: unknown[]) {
                refresh();
                const r = Reflect.apply(next, this, args);
                const proto = this.searchQuery ? Reflect.getPrototypeOf(this.searchQuery) : null;
                if (queryPatched || !isSearchQueryProto(proto)) return r;
                queryPatched = true;
                plugin.register(around(proto, {
                    match: (m) => function (this: unknown, file: TFile, content: string) {
                        const t = ocr(file);
                        if (t === null) return Reflect.apply(m, this, [file, content]);
                        const mdFile: unknown = Object.create(file, { extension: { value: 'md' } });
                        return Reflect.apply(m, this, [mdFile instanceof TFile ? mdFile : file, t]);
                    },
                }));
                if (!active()) return r;
                this.searchQuery = null;
                return Reflect.apply(next, this, args);
            },
        }));

        if (active()) this.setCoreSearch();
        return true;
    }

    async enable() {
        if (this.enabled) return;
        this.enabled = true;
        const { app } = this.plugin;
        const gen = this.gen;
        await loadNode();
        await this.load();
        if (gen !== this.gen) return;
        this.loadDevice();
        if (ImageTextSearch.canReadImages) {
            this.native.checkMarker(
                this.appId,
                ImageTextSearch.canChooseEngine,
                this.storedEngine,
                (engine) => this.plugin.app.saveLocalStorage(ENGINE_KEY, engine),
                () => this.engine,
            );
            this.applyKill();
        }

        this.plugin.addCommand({ id: COMMAND_ID, name: 'Search text in images and PDFs', callback: this.open });
        this.plugin.addCommand({ id: CLEAN_SHARED_ID, name: 'Remove image text from other devices…', callback: this.openCleanShared });
        this.ribbon = this.plugin.addRibbonIcon('scan-text', 'Search text in images and PDFs', this.open);
        await this.shared.loadShared();
        if (gen !== this.gen) return;
        this.setCoreSearch();
        this.plugin.addCommand({ id: REBUILD_ID, name: 'Rebuild image and PDF text index', callback: () => void this.rebuild() });
        this.plugin.addCommand({ id: UNLOCK_ID, name: 'Unlock password-protected PDFs for text search', callback: this.openUnlock });
        if (ImageTextSearch.canReadImages && !Platform.isMacOS) {
            this.plugin.addCommand({ id: REMOVE_BUILTIN_ID, name: 'Remove downloaded built-in OCR files', callback: () => void this.removeBuiltin() });
        }

        app.workspace.onLayoutReady(() => {
            if (gen !== this.gen) return;
            let started = ImageTextSearch.canReadImages;
            const changed = (f: TAbstractFile) => { if (started && ImageTextSearch.readable(f)) this.scheduleScan(); };
            this.refs = [
                app.vault.on('create', changed),
                app.vault.on('modify', changed),
                app.vault.on('delete', (f) => {
                    if (!this.index[f.path]) return;
                    this.put(f.path);
                    void this.save(); // immediate: a mobile kill within a debounce window loses unlocked-PDF text
                    this.shared.scheduleShared();
                }),
                app.vault.on('rename', (f, old) => {
                    if (!this.index[old]) return;
                    this.put(f.path, this.index[old]);
                    this.put(old);
                    void this.save(); // immediate: a mobile kill within a debounce window loses unlocked-PDF text
                    this.shared.scheduleShared();
                }),
            ];
            if (ImageTextSearch.canReadImages) {
                void this.scan();
            } else {
                this.mobileScanTimer = window.setTimeout(() => {
                    this.mobileScanTimer = null;
                    if (gen !== this.gen) return;
                    started = true;
                    void this.scan();
                }, MOBILE_SCAN_DELAY);
            }
        });
    }

    /** Stops indexing and removes the UI. The index stays (memory and IndexedDB), so re-enabling is instant. */
    disable() {
        if (!this.enabled) return;
        this.enabled = false;
        const disableGen = ++this.gen;
        this.refs.forEach((r) => this.plugin.app.vault.offref(r));
        this.refs = [];
        this.ribbon?.remove();
        this.ribbon = null;
        this.setCoreSearch();
        this.plugin.removeCommand(COMMAND_ID);
        this.plugin.removeCommand(CLEAN_SHARED_ID);
        this.plugin.removeCommand(REBUILD_ID);
        this.plugin.removeCommand(UNLOCK_ID);
        this.plugin.removeCommand(REMOVE_BUILTIN_ID);
        this.rereadNotice?.hide();
        this.rereadNotice = null;
        this.stopOcr();
        if (this.scanTimer !== null) { window.clearTimeout(this.scanTimer); this.scanTimer = null; }
        if (this.mobileScanTimer !== null) { window.clearTimeout(this.mobileScanTimer); this.mobileScanTimer = null; }
        this.shared.clearTimer();
        this.native.clearMarker(this.appId);
        this.saving = this.saving.then(() => {
            if (disableGen !== this.gen || this.enabled) return;
            this.store?.close();
            this.store = null;
            this.loaded = false;
        });
    }

    /** The setting turned off: disable(), then delete everything the feature keeps on this device. */
    async turnOff() {
        this.disable();
        const gen = this.gen;
        await (this.saving = this.saving.then(async () => {
            if (gen !== this.gen || this.enabled) return;
            this.store?.close();
            this.store = null;
            this.index = {};
            this.dirty.clear();
            this.clearStore = false;
            this.migrating = false;
            this.loaded = false;
            try {
                await OcrIndexStore.delete(indexDbName(this.appId));
            } catch (e) { console.error('Enhanced Canvas OCR: deleting the index failed', e); }
            this.plugin.app.saveLocalStorage(DEVICE_KEY, null);
            if (!this.builtin.assets.isDownloading) {
                try { await this.builtin.assets.clear(); } catch (e) { console.error('Enhanced Canvas OCR: removing the built-in OCR files failed', e); }
                this.builtinBroken = false;
                this.blockNoticed = false;
                this.offerNoticed = false;
            }
            await this.shared.deleteOwnFiles();
            this.shared.clearAll();
            this.failed.clear();
            this.reread.clear();
            this.readBy.clear();
            this.broken = false;
            this.blockedBy = null;
            this.native.silentRuns = 0;
            this.pdfLockChecked = false;
            this.indexVersion++;
        }));
    }

    /** `app.appId`: what Obsidian keys each vault's localStorage with; stays the same when the vault folder moves. */
    private get appId(): string { return this.plugin.app.appId ?? 'default'; }

    /** Mirrors the device-wide verdict into `broken`, so every vault on this computer pauses (or resumes) alike. */
    private applyKill() {
        const kill = readKill();
        if (kill && !kill.continued) {
            if (this.blockedBy === 'killed') return;
            this.broken = true;
            this.blockedBy = 'killed';
            this.saveDevice();
        } else if (this.blockedBy === 'killed') {
            this.broken = false;
            this.blockedBy = null;
            this.saveDevice();
        }
    }

    /** The system OCR was killed along with Obsidian and is off until the user allows it again. */
    get systemKilled() { return ImageTextSearch.canReadImages && !Platform.isLinux && readKill()?.continued === false; }

    allowSystemAgain() {
        const kill = readKill();
        if (kill) writeKill({ ...kill, continued: true });
        this.applyKill();
        this.blockNoticed = false;
        if (ImageTextSearch.canChooseEngine && this.engine !== 'system') this.setEngine('system');
        else if (this.enabled) void this.scan();
    }

    private stopOcr() {
        this.native.stop();
        this.builtin.dispose();
    }

    /** Reads this device's index from IndexedDB, once. */
    private async load() {
        const gen = this.gen;
        await this.saving; // wait for any pending disable() close or turnOff() delete
        if (gen !== this.gen || this.loaded) return;
        let store = this.store;
        let stored: { entries: OcrIndex; migrated: boolean } | null = null;
        const dropped = () => { if (store !== this.store) store?.close(); };
        try {
            store ??= await OcrIndexStore.open<OcrEntry>(indexDbName(this.appId));
            stored = await store.readAll();
        } catch (e) {
            if (gen !== this.gen) return dropped();
            console.warn('Enhanced Canvas OCR: IndexedDB is unavailable; the index is kept in memory until Obsidian restarts', e);
            store?.close();
            store = null;
        }
        if (gen !== this.gen) return dropped();
        this.store = store;
        this.index = stored?.entries ?? {};
        this.indexVersion++;
        if (!stored?.migrated && !await this.migrate(gen)) return;
        if (gen !== this.gen) return; // disable() ran during migrate's save and closed the store
        this.loaded = true;
    }

    private async migrate(gen: number): Promise<boolean> {
        const { vault, workspace } = this.plugin.app;
        const { adapter } = vault;
        const dir = this.plugin.manifest.dir;
        const old: Record<string, unknown> = {};
        let complete = true;
        if (dir) {
            const read = async (path: string) => {
                try {
                    if (await adapter.exists(path)) {
                        const raw = parseJsonUnknown(await adapter.read(path));
                        if (isRecord(raw)) Object.assign(old, raw);
                    }
                } catch (e) {
                    complete = false;
                    console.warn('Enhanced Canvas OCR: reading the old index failed', path, e);
                }
            };
            await read(normalizePath(`${dir}/ocr-index.json`));
            const legacyDir = normalizePath(`${dir}/ocr-index`);
            try {
                if (await adapter.exists(legacyDir)) {
                    for (const p of (await adapter.list(legacyDir)).files) {
                        if (p.endsWith('.json')) await read(normalizePath(p));
                    }
                }
            } catch (e) {
                complete = false;
                console.warn('Enhanced Canvas OCR: listing the old index failed', e);
            }
        }
        if (!ImageTextSearch.canReadImages) await new Promise<void>((r) => workspace.onLayoutReady(r));
        if (gen !== this.gen) return false;
        for (const [p, raw] of Object.entries(old)) {
            const e = toOcrEntry(raw);
            if (p in this.index || !e) continue;
            if (!ImageTextSearch.canReadImages) {
                const f = vault.getAbstractFileByPath(p);
                if (!(f instanceof TFile) || !isPdf(f) || f.stat.mtime !== e.m) continue;
            }
            this.put(p, e);
        }
        this.migrating = complete;
        if (this.dirty.size || this.migrating) await this.save();
        return true;
    }

    /** Device state in localStorage, beside the index. */
    private loadDevice() {
        const raw: unknown = this.plugin.app.loadLocalStorage(DEVICE_KEY);
        const d = isRecord(raw) ? raw : {};
        this.failed = new Map(
            isRecord(d.failed)
                ? Object.entries(d.failed).filter((e): e is [string, number] => typeof e[1] === 'number')
                : [],
        );
        this.reread = new Set(
            Array.isArray(d.reread)
                ? (d.reread as unknown[]).filter((p): p is string => typeof p === 'string')
                : [],
        );
        const by: unknown[] = Array.isArray(d.readBy)
            ? (d.readBy as unknown[])
            : d.readImage === true ? [ImageTextSearch.canChooseEngine ? this.storedEngine ?? 'system' : this.engine] : [];
        this.readBy = new Set(by.filter((e): e is OcrEngine => e === 'builtin' || e === 'system'));
        this.pdfLockChecked = d.pdfLockChecked === true;
        this.broken = d.broken === true;
        this.blockedBy = this.broken && isOcrBlock(d.blockedBy) ? d.blockedBy : null;
    }

    private saveDevice() {
        this.plugin.app.saveLocalStorage(DEVICE_KEY, {
            failed: Object.fromEntries(this.failed),
            reread: [...this.reread],
            readBy: [...this.readBy],
            pdfLockChecked: this.pdfLockChecked,
            broken: this.broken,
            blockedBy: this.blockedBy,
        });
    }

    /** Picks up other devices' shared image text that sync replaced. */
    async refresh() {
        if (!this.enabled) return;
        await this.shared.loadShared();
    }

    private openCleanShared = () => {
        if (this.enabled) void this.shared.loadShared().then(() => { if (this.enabled) new SharedCleanupModal(this).open(); });
    };

    removeShared(ids: string[]) { return this.shared.removeShared(ids); }

    entryOf(path: string, file?: TAbstractFile | null): OcrEntry | null {
        return this.shared.entryOf(this.index, path, file);
    }

    /** Writes the changed paths to IndexedDB in one transaction. */
    private save() {
        if (this.saveQueued) return this.saving;
        this.saveQueued = true;
        return this.saving = this.saving.then(async () => {
            this.saveQueued = false;
            const { store } = this;
            if (!store) {
                this.dirty.clear();
                this.clearStore = false;
                this.migrating = false;
                return;
            }
            const paths = [...this.dirty], clear = this.clearStore, migrated = this.migrating;
            this.dirty.clear();
            this.clearStore = false;
            const puts: [string, OcrEntry][] = [], dels: string[] = [];
            for (const p of paths) { const e = this.index[p]; if (e) puts.push([p, e]); else dels.push(p); }
            try {
                await store.write(puts, dels, { clear, migrated });
                if (migrated) this.migrating = false;
            } catch (e) {
                paths.forEach((p) => this.dirty.add(p));
                if (clear) this.clearStore = true;
                console.error('Enhanced Canvas OCR: saving the index failed', e);
            }
        });
    }

    /** Forgets every reading, failures included, and reads all images again (keeps unlocked PDFs). */
    private async rebuild() {
        if (this.scanTimer !== null) { window.clearTimeout(this.scanTimer); this.scanTimer = null; }
        const gen = ++this.gen;
        this.stopOcr();
        this.index = Object.fromEntries(Object.entries(this.index).filter(([, e]) => e.pw === 'unlocked'));
        this.indexVersion++;
        this.clearStore = true;
        this.dirty.clear();
        for (const p of Object.keys(this.index)) this.dirty.add(p);
        this.failed.clear();
        this.reread.clear();
        this.broken = false;
        this.blockedBy = null;
        this.builtinBroken = false;
        this.blockNoticed = false;
        this.saveDevice();
        if (ImageTextSearch.canReadImages) this.applyKill();
        this.native.silentRuns = 0;
        this.rebuilding = true;
        try {
            await this.save();
        } finally {
            this.rebuilding = false;
        }
        if (!this.enabled || gen !== this.gen) return;
        new Notice('Enhanced Canvas: rebuilding the image and PDF text index…');
        void this.scan();
    }

    /** OCR every image whose mtime changed since it was indexed; drop entries whose image is gone or excluded. */
    private async scan() {
        if (this.scanning) { this.rescan = true; return; }
        this.scanning = true;
        const { vault, metadataCache } = this.plugin.app;
        const excluded = (p: string) => metadataCache.isUserIgnored?.(p) ?? false;
        const stale = (f: TFile) => {
            if (this.reread.has(f.path)) return true;
            const e = this.index[f.path];
            if (e?.m === f.stat.mtime) return !this.pdfLockChecked && isPdf(f) && !e.l.length && !e.pw;
            return this.failed.get(f.path) !== f.stat.mtime;
        };
        let locked = 0;
        try {
            do {
                this.rescan = false;
                const gen = this.gen;
                const gone = Object.keys(this.index).filter((p) => !ImageTextSearch.readable(vault.getAbstractFileByPath(p)) || excluded(p));
                gone.forEach((p) => this.put(p));
                if (gone.length) await this.save();
                const lost = [...this.failed.keys()].filter((p) => !ImageTextSearch.readable(vault.getAbstractFileByPath(p)) || excluded(p));
                lost.forEach((p) => this.failed.delete(p));
                const lostReread = [...this.reread].filter((p) => !isImageFile(vault.getAbstractFileByPath(p)) || excluded(p));
                lostReread.forEach((p) => this.reread.delete(p));
                if (lost.length || lostReread.length) this.saveDevice();

                const all = vault.getFiles().filter((f) => ImageTextSearch.readable(f) && !excluded(f.path) && stale(f));
                const missing = ImageTextSearch.canReadImages && this.engine === 'builtin' && !(await this.builtin.assets.ready());
                if (gen !== this.gen) continue;
                if (!missing && ImageTextSearch.canChooseEngine && this.storedEngine === null && this.readBy.has('system')) {
                    this.setEngine('builtin');
                    continue;
                }
                const skipImages = this.paused || missing;
                if (skipImages && all.some((f) => !isPdf(f))) {
                    if (this.paused) this.noticePaused();
                    else this.offerDownload();
                }
                const todo = skipImages ? all.filter(isPdf) : all;
                const notice = todo.length > BATCH || todo.filter(isPdf).length > PDF_BATCH ? new Notice('', 0) : null;
                let warned = false;
                try {
                    for (let i = 0, n = 0; i < todo.length && gen === this.gen; i += n) {
                        notice?.setMessage(`Enhanced Canvas: reading text in ${ImageTextSearch.canReadImages ? 'images and PDFs' : 'PDFs'} ${i} / ${todo.length}`);
                        let pdfs = 0;
                        const max = this.engine === 'builtin' ? this.builtin.batchSize : BATCH;
                        for (n = 0; i + n < todo.length && n < max && pdfs < PDF_BATCH; n++) if (isPdf(todo[i + n])) pdfs++;
                        const batch = todo.slice(i, i + n);
                        const mtimes = batch.map((f) => f.stat.mtime);
                        const lines = await this.ocr(batch, gen);
                        if (gen !== this.gen) break;

                        let bad = 0, badCodec = 0;
                        batch.forEach((f, j) => {
                            const l = lines[j];
                            if (l === undefined) return;
                            this.reread.delete(f.path);
                            if (l === 'locked') {
                                const e = this.index[f.path];
                                if (e?.pw === 'unlocked' && e.m === mtimes[j]) return;
                                if (vault.getAbstractFileByPath(f.path) !== f) return;
                                this.put(f.path, { m: mtimes[j], l: [], pw: 'locked' });
                                locked++;
                            } else if (!l) {
                                this.failed.set(f.path, mtimes[j]); bad++;
                                if (NEEDS_CODEC.test(f.extension)) badCodec++;
                                console.warn('Enhanced Canvas OCR: could not read', f.path);
                            } else if (vault.getAbstractFileByPath(f.path) === f) {
                                this.put(f.path, { m: mtimes[j], l });
                            }
                        });
                        await this.save();
                        this.saveDevice();
                        if (bad && !warned) {
                            warned = true;
                            const codec = Platform.isWin && badCodec
                                ? ` ${badCodec} of them are HEIC or WebP, which Windows reads only with "HEIF Image Extensions" / "WebP Image Extensions" from the Microsoft Store.`
                                : '';
                            new Notice(`Enhanced Canvas: couldn't read text in ${bad} file${bad === 1 ? '' : 's'}.${codec} They're retried when changed, or run "Rebuild image and PDF text index".`);
                        }
                    }
                } finally {
                    notice?.hide();
                }
                if (gen === this.gen && !this.pdfLockChecked) { this.pdfLockChecked = true; this.saveDevice(); }
            } while (this.rescan && this.enabled);
        } finally {
            this.scanning = false;
        }
        this.shared.scheduleShared();
        if (locked && this.enabled) {
            const n = this.lockedPdfs().length;
            if (!n) return;
            const notice = new Notice(createFragment((el) => {
                el.appendText(`Enhanced Canvas: ${n} PDF${n === 1 ? ' is' : 's are'} password-protected, so ${n === 1 ? 'its' : 'their'} text isn't searchable yet. `);
                el.createEl('a', { text: 'Unlock…', href: '#' }).addEventListener('click', (e) => { e.preventDefault(); notice.hide(); this.openUnlock(); });
            }), 0);
        }
    }

    private openUnlock = () => { if (this.enabled) new PdfUnlockModal(this).open(); };

    /** PDFs waiting for a password; one changed since it was found locked waits for the next scan instead. */
    lockedPdfs(): TFile[] {
        const { vault } = this.plugin.app;
        return Object.entries(this.index).flatMap(([p, e]) => {
            const f = vault.getAbstractFileByPath(p);
            return e.pw === 'locked' && f instanceof TFile && e.m === f.stat.mtime ? [f] : [];
        }).sort((a, b) => a.path.localeCompare(b.path));
    }

    /** Reads a locked PDF with `password` into the index. The password is used for this read only and never stored. */
    async unlockPdf(f: TFile, password: string): Promise<'ok' | 'wrong' | 'failed'> {
        const m = f.stat.mtime;
        const gen = this.gen;
        const l = await readPdf(this.plugin.app.vault, f, () => gen === this.gen && this.enabled, password);
        if (l === 'locked') return 'wrong';
        if (!l || !this.enabled || this.plugin.app.vault.getAbstractFileByPath(f.path) !== f) return 'failed';
        this.put(f.path, { m, l, pw: 'unlocked' });
        await this.save();
        return 'ok';
    }

    private async ocr(files: TFile[], gen: number): Promise<(OcrLine[] | null | undefined | 'locked')[]> {
        const engine = this.engine;
        const system = engine === 'system';
        const wasBroken = this.broken;
        const skip = () => this.paused;
        const images = skip() ? [] : files.filter((f) => !isPdf(f));
        let read = images.length ? await this.ocrImages(images) : [];
        if (!read && images.length > 1 && !this.paused) {
            read = [];
            let crashed = 0;
            let silent = 0;
            for (const f of images) {
                if (gen !== this.gen) return [];
                if (this.paused) break;
                const one = await this.ocrImages([f]);
                if (!one) { crashed++; if (this.native.silentRuns) silent++; }
                read.push(one?.[0] ?? null);
                if (crashed === read.length && (read.length === 3 || read.length === images.length)) {
                    this.pause();
                    if (system && Platform.isWin && silent === crashed && !this.blockedBy) this.blockedBy = 'stopped';
                    break;
                }
            }
        }
        if (gen !== this.gen) return [];
        if (system && !this.broken && this.native.silentRuns >= 3) {
            this.broken = true;
            if (!this.blockedBy) this.blockedBy = 'stopped';
        }
        if (read?.some(Boolean)) this.readBy.add(engine);
        const decodable = images.flatMap((f, j) => (ALWAYS_DECODABLE.test(f.extension) ? [j] : []));
        if (decodable.length > 1 && decodable.every((j) => !read?.[j]) && !this.readBy.has(engine)) {
            console.warn('Enhanced Canvas OCR: no image could be read, pausing image OCR:', decodable.map((j) => images[j].path));
            this.pause();
        }
        if (this.broken !== wasBroken) this.saveDevice();
        if (images.length && this.paused) this.noticePaused();
        const out: (OcrLine[] | null | undefined | 'locked')[] = [];
        let k = 0;
        for (const f of files) {
            if (gen !== this.gen) break;
            out.push(isPdf(f) ? await readPdf(this.plugin.app.vault, f, () => gen === this.gen) : skip() ? undefined : read?.[k++] ?? null);
        }
        return out;
    }

    private noticePaused() {
        if (this.blockNoticed) return;
        this.blockNoticed = true;
        if (this.engine !== 'builtin' && this.blockedBy === 'killed') { this.noticeKilled(); return; }
        const rebuild = 'Then run "Rebuild image and PDF text index".';
        if (this.engine === 'builtin') {
            new Notice(`Enhanced Canvas: the built-in OCR isn't working, so reading images is paused. PDFs are still indexed. See the developer console (Ctrl+Shift+I) for the error. ${rebuild}`, 0);
            return;
        }
        const why = this.blockedBy ? BLOCK_HINT[this.blockedBy] : 'See the developer console (Ctrl+Shift+I) for the error.';
        if (!ImageTextSearch.canChooseEngine) {
            new Notice(`Enhanced Canvas: macOS OCR isn't working, so reading images is paused. ${why} ${rebuild}`, 0);
            return;
        }
        const notice = new Notice(createFragment((el) => {
            el.appendText(`Enhanced Canvas: Windows OCR isn't working, so reading images is paused. ${why} `);
            el.appendText(this.blockedBy === 'no-language'
                ? `${rebuild} Or use the built-in OCR instead, which needs no language pack: `
                : 'Use the built-in OCR instead: it runs inside Obsidian, without PowerShell. ');
            el.createEl('button', { text: `Use built-in OCR (${MB(ASSETS_BYTES)} MB download)` }).addEventListener('click', (e) => {
                e.stopPropagation();
                notice.hide();
                this.setEngine('builtin');
            });
        }), 0);
    }

    private noticeKilled() {
        const name = Platform.isWin ? 'Windows OCR' : 'macOS OCR';
        const final = (readKill()?.kills ?? 1) > 1;
        const notice = new Notice(createFragment((el) => {
            el.appendText(`Enhanced Canvas: Obsidian was closed while ${name} was reading images, possibly by company security software. Reading images is paused so it doesn't happen again; PDFs are still indexed. `);
            if (final) el.appendText(`It happened again after you chose to keep using it. To try once more anyway, use "Try ${name} again" in this plugin's settings. `);
            const button = (text: string, run: () => void) => el.createEl('button', { text }).addEventListener('click', (e) => {
                e.stopPropagation();
                notice.hide();
                run();
            });
            if (ImageTextSearch.canChooseEngine) button(`Use built-in OCR (${MB(ASSETS_BYTES)} MB download)`, () => this.setEngine('builtin'));
            if (!final) button(`Keep using ${name}`, () => this.allowSystemAgain());
        }), 0);
    }

    private offerDownload() {
        if (this.offerNoticed) return;
        this.offerNoticed = true;
        const bytes = this.builtin.assets.missingBytes;
        const notice = new Notice(createFragment((el) => {
            el.appendText(bytes < ASSETS_BYTES
                ? `Enhanced Canvas: the built-in OCR needs one more download of about ${MB(bytes)} MB before it can read new images. PDFs are indexed meanwhile. `
                : `Enhanced Canvas: to read the text in your images, the built-in OCR needs a one-time download of about ${MB(ASSETS_BYTES)} MB. It then runs on your computer. PDFs are indexed meanwhile. `);
            el.createEl('button', { text: 'Download' }).addEventListener('click', (e) => {
                e.stopPropagation();
                notice.hide();
                void this.downloadBuiltin();
            });
            if (ImageTextSearch.canChooseEngine) el.createDiv({ text: 'To use Windows OCR instead (no download, one language; company security software may block it), choose it in settings → OCR engine.' });
        }), 0);
    }

    async downloadBuiltin() {
        this.offerNoticed = true;
        const { assets } = this.builtin;
        if (!assets.isDownloading && await assets.ready()) {
            if (this.enabled) void this.scan();
            return;
        }
        if (assets.isDownloading) return;
        const text = (done: number, total: number) => `Enhanced Canvas: downloading built-in OCR: ${MB(done)} / ${MB(total)} MB`;
        const progress = new Notice(text(0, ASSETS_BYTES), 0);
        const r = await assets.download((done, total) => progress.setMessage(text(done, total)));
        progress.hide();
        if (r === 'ok') {
            this.builtinBroken = false;
            if (this.enabled && this.engine === 'builtin') {
                new Notice('Enhanced Canvas: built-in OCR is ready. Reading images…');
                void this.scan();
            } else new Notice('Enhanced Canvas: built-in OCR is ready.');
            return;
        }
        const notice = new Notice(createFragment((el) => {
            el.appendText(`Enhanced Canvas: ${DOWNLOAD_FAILED[r]} `);
            if (r === 'storage') return;
            el.createEl('button', { text: 'Retry' }).addEventListener('click', (e) => {
                e.stopPropagation();
                notice.hide();
                void this.downloadBuiltin();
            });
        }), 0);
    }

    setEngine(engine: OcrEngine) {
        if (!ImageTextSearch.canChooseEngine) return;
        const other = [...this.readBy].some((e) => e !== engine);
        this.plugin.app.saveLocalStorage(ENGINE_KEY, engine);
        this.blockNoticed = false;
        this.gen++;
        this.stopOcr();
        const { vault } = this.plugin.app;
        const retry = [...this.failed.keys()].filter((p) => isImageFile(vault.getAbstractFileByPath(p)));
        retry.forEach((p) => this.failed.delete(p));
        this.saveDevice();
        if (engine === 'builtin') void this.downloadBuiltin();
        else if (this.enabled) void this.scan();
        if (this.enabled && other) this.offerReread(engine);
        else this.rereadNotice?.hide();
    }

    private offerReread(engine: OcrEngine) {
        const { vault } = this.plugin.app;
        const n = Object.keys(this.index).filter((p) => !this.reread.has(p) && isImageFile(vault.getAbstractFileByPath(p))).length;
        this.rereadNotice?.hide();
        if (!n) return;
        const name = engine === 'builtin' ? 'the built-in OCR' : 'Windows OCR';
        const notice = this.rereadNotice = new Notice(createFragment((el) => {
            el.appendText(`Enhanced Canvas: ${n} image${n === 1 ? '' : 's'} already read keep${n === 1 ? 's' : ''} the text from the previous engine. `);
            el.createEl('button', { text: `Read again with ${name}` }).addEventListener('click', (e) => {
                e.stopPropagation();
                notice.hide();
                this.rereadImages();
            });
        }), 0);
    }

    private rereadImages() {
        if (!this.enabled) return;
        const { vault } = this.plugin.app;
        for (const p of Object.keys(this.index)) if (isImageFile(vault.getAbstractFileByPath(p))) this.reread.add(p);
        this.saveDevice();
        void this.scan();
    }

    private async removeBuiltin() {
        if (this.builtin.assets.isDownloading) {
            new Notice('Enhanced Canvas: the built-in OCR is still downloading. Try again once it finishes.');
            return;
        }
        this.gen++;
        this.stopOcr();
        try {
            await this.builtin.assets.clear();
        } catch (e) {
            console.error('Enhanced Canvas OCR (built-in): removing the files failed', e);
            new Notice('Enhanced Canvas: couldn\'t remove the built-in OCR files. See the developer console (Ctrl+Shift+I).');
            return;
        }
        new Notice(`Enhanced Canvas: removed the built-in OCR files from this device.`);
        this.builtinBroken = false;
        this.blockNoticed = false;
        this.offerNoticed = false;
        if (this.enabled) void this.scan();
    }

    private async ocrImages(files: TFile[]): Promise<(OcrLine[] | null)[] | null> {
        const gen = this.gen;
        if (this.engine === 'system') {
            return this.native.run(this.plugin.app.vault, files, this.appId, {
                isAlive: () => gen === this.gen,
                isEnabled: () => this.enabled,
                onBlock: (why) => { this.broken = true; this.blockedBy = why; },
            });
        }
        const read = await this.builtin.read(files, () => gen === this.gen);
        read?.forEach((l) => l?.forEach((x) => (x[0] = x[0].replace(CJK_GAP, '$1'))));
        return read;
    }

    /** Normalized text of each line, cached per index entry (a re-read image gets a new array). */
    private normCache = new WeakMap<OcrLine[], string[]>();
    private norm(l: OcrLine[]) {
        let n = this.normCache.get(l);
        if (!n) this.normCache.set(l, n = l.map((x) => normalizeText(x[0])));
        return n;
    }

    /** OCR lines of one image with their normalized text (entryOf); null when off or not indexed. */
    textOf(path: string) {
        const l = this.enabled ? this.entryOf(path)?.l : undefined;
        return this.enabled && l ? { lines: l, norm: this.norm(l) } : null;
    }

    /** Every match of `input` (parseTextQuery syntax) among files of `kind`, most matching lines first and numbered. */
    search(input: string, kind: FileKind = 'all'): ImageTextSearchResult {
        const query = parseTextQuery(input), terms = queryTerms(query);
        const { vault } = this.plugin.app;
        const results: ImageTextResult[] = [];
        const counts: Record<FileKind, number> = { all: 0, image: 0, pdf: 0 };
        if (!terms.length) return { results, counts };
        const matchesLines = (lines: OcrLine[]) => {
            const norm = this.norm(lines);
            return matchesTextQuery(query, (t) => norm.some((n) => n.includes(t))) ? norm : null;
        };

        if (!this.shared.remote.size) {
            for (const [path, entry] of Object.entries(this.index)) {
                const norm = matchesLines(entry.l);
                if (!norm) continue;
                const file = vault.getAbstractFileByPath(path);
                if (!isIndexedFile(file)) continue;
                const fileKind: FileKind = isImageFile(file) ? 'image' : 'pdf';
                counts.all++;
                counts[fileKind]++;
                if (kind !== 'all' && kind !== fileKind) continue;
                results.push({ path, terms, n: 0, kind: fileKind, hits: entry.l.filter((_, i) => terms.some((t) => norm[i].includes(t))) });
            }
        } else {
            for (const path of this.shared.entryPaths(this.index)) {
                const local = this.index[path];
                let anyMatch = local ? matchesLines(local.l) !== null : false;
                if (!anyMatch) {
                    for (const d of this.shared.remote.values()) {
                        const s = d.entries.get(path);
                        if (s && matchesLines(s.e.l) !== null) { anyMatch = true; break; }
                    }
                }
                if (!anyMatch) continue;
                const file = vault.getAbstractFileByPath(path);
                if (!isIndexedFile(file)) continue;
                const l = this.entryOf(path, file)?.l;
                if (!l) continue;
                const norm = matchesLines(l);
                if (!norm) continue;
                const fileKind: FileKind = isImageFile(file) ? 'image' : 'pdf';
                counts.all++;
                counts[fileKind]++;
                if (kind !== 'all' && kind !== fileKind) continue;
                results.push({ path, terms, n: 0, kind: fileKind, hits: l.filter((_, i) => terms.some((t) => norm[i].includes(t))) });
            }
        }
        results.sort((a, b) => b.hits.length - a.hits.length);
        results.forEach((r, i) => (r.n = i + 1));
        return { results, counts };
    }

    /** Indexed image path → notes that embed or link it. Walks every link once: build per modal, not per result. */
    backlinks() {
        const map = new Map<string, string[]>();
        for (const [source, links] of Object.entries(this.plugin.app.metadataCache.resolvedLinks)) {
            for (const dest in links) {
                if (!this.shared.hasEntry(this.index, dest)) continue;
                const sources = map.get(dest);
                if (sources) sources.push(source); else map.set(dest, [source]);
            }
        }
        return map;
    }

    /** Line in `source` of its first embed of or link to the image. */
    refLine(source: string, imagePath: string) {
        const { metadataCache } = this.plugin.app;
        const cache = metadataCache.getCache(source);
        return [...(cache?.embeds ?? []), ...(cache?.links ?? [])]
            .find((r) => metadataCache.getFirstLinkpathDest(r.link.split('#')[0], source)?.path === imagePath)
            ?.position.start.line ?? 0;
    }
}

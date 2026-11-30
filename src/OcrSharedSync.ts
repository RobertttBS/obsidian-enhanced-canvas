import { App, normalizePath, Platform, TAbstractFile, TFile } from 'obsidian';
import { isRecord, parseJsonUnknown } from './CanvasUtils';
import { nodeHostname } from './NativeOcr';
import {
    DELTA_BYTES,
    deltaBody,
    entryJson,
    isImagePath,
    toOcrEntry,
    OcrEntry,
    OcrIndex,
    OwnShared,
    PART_BYTES,
    SHARED_DELAY,
    SHARED_FILE,
    SHARED_ID_KEY,
    SharedDevice,
    SharedEntry,
    SharedList,
    utf8Bytes,
} from './OcrTypes';
import { randomId } from './utils';

export interface OcrSharedSyncHooks {
    isEnabled(): boolean;
    isScanning(): boolean;
    isRebuilding(): boolean;
    inCoreSearch(): boolean;
    getIndex(): OcrIndex;
    queueWrite(fn: () => Promise<void>): void;
    onMutate(): void;
    setCoreSearch(): void;
}

/**
 * Cross-device image text sharing through `${configDir}/enhanced-canvas-ocr.<id>*.json`.
 * Desktops write their image OCR entries; every device reads other devices' files.
 */
export class OcrSharedSync {
    /** Other devices' shared image text, by device id (loadShared). Read-only to callers. */
    readonly remote = new Map<string, SharedDevice>();
    private sharedLoading: Promise<void> | null = null;
    private sharedSeen = new Map<string, string>(); // device id → its files' mtimes when last read, read or not
    private own: OwnShared | null = null; // this device's shared files, known after the first write (desktop)
    private sharedTimer: number | null = null; // pending saveShared()

    constructor(private app: App, private hooks: OcrSharedSyncHooks) {}

    /** This device's id in its shared file names; null until its first write. */
    private get storedId(): string | null {
        const v: unknown = this.app.loadLocalStorage(SHARED_ID_KEY);
        return typeof v === 'string' && /^[0-9a-f]+$/.test(v) ? v : null;
    }

    private newId(): string {
        const id = randomId();
        this.app.saveLocalStorage(SHARED_ID_KEY, id);
        return id;
    }

    /** Shared files in the config folder's top level, by device id. */
    async listShared(): Promise<SharedList> {
        const { adapter, configDir } = this.app.vault;
        const out: SharedList = new Map();
        for (const path of (await adapter.list(normalizePath(configDir))).files) {
            const m = SHARED_FILE.exec(path.slice(path.lastIndexOf('/') + 1));
            if (!m) continue;
            const files = out.get(m[1]) ?? [];
            files.push({ path: normalizePath(path), part: m[2] });
            out.set(m[1], files);
        }
        return out;
    }

    /**
     * Reads the other devices' shared files that changed since the last read (all devices; this one's are skipped).
     * A device whose files fail to read (mid-sync, damaged, another device's id inside) keeps what was read before.
     * Calls made while one runs share it.
     */
    loadShared(): Promise<void> {
        return this.sharedLoading ??= this.readShared().finally(() => { this.sharedLoading = null; });
    }

    private async readShared(): Promise<void> {
        const { adapter } = this.app.vault;
        let listed: SharedList;
        try {
            listed = await this.listShared();
        } catch (e) {
            console.warn('Enhanced Canvas OCR: listing shared image text failed', e);
            return;
        }
        const self = this.own?.id ?? this.storedId;
        listed.delete(self ?? '');
        let mutated = false;
        for (const id of [...this.remote.keys()]) {
            if (!listed.has(id)) {
                this.remote.delete(id); // removed (cleanup command)
                mutated = true;
            }
        }
        for (const id of [...this.sharedSeen.keys()]) {
            if (!listed.has(id)) this.sharedSeen.delete(id);
        }
        for (const [id, list] of listed) {
            try {
                const files: Record<string, number> = {};
                for (const { path } of list) {
                    const s = await adapter.stat(path);
                    if (s) files[path] = s.mtime;
                }
                const sig = JSON.stringify(files);
                if (this.sharedSeen.get(id) === sig) continue; // read before (or failed before: not again until it changes)
                this.sharedSeen.set(id, sig);
                type Doc = { name?: unknown; writtenAt: unknown; entries: Record<string, unknown>; removed?: unknown };
                const docs: { part: string | undefined; d: Doc }[] = [];
                for (const { path, part } of list) {
                    if (!(path in files)) continue;
                    const d = parseJsonUnknown(await adapter.read(path));
                    if (!isRecord(d) || d.v !== 1 || d.device !== id || !isRecord(d.entries)) {
                        throw new Error(`not ${id}'s shared file: ${path}`);
                    }
                    docs.push({
                        part,
                        d: {
                            name: d.name,
                            writtenAt: d.writtenAt,
                            entries: d.entries,
                            removed: d.removed,
                        },
                    });
                }
                if (!docs.length) continue;
                // A delta alone (mid-sync: it's small and arrives first, or the base is being replaced) isn't the device's text.
                if (!docs.some((x) => x.part === undefined)) throw new Error(`no base file yet for ${id}`);
                // The base, then the delta: its `removed` first, then its entries over the base.
                const entries = new Map<string, SharedEntry>();
                const add = (d: { writtenAt: unknown; entries: Record<string, unknown> }) => {
                    const w = typeof d.writtenAt === 'number' ? d.writtenAt : 0;
                    for (const [p, e] of Object.entries(d.entries)) {
                        const entry = toOcrEntry(e);
                        if (entry) entries.set(p, { e: { m: entry.m, l: entry.l }, w });
                    }
                };
                const delta = docs.find((x) => x.part === 'new')?.d;
                for (const { part, d } of docs) if (part !== 'new') add(d);
                if (delta) {
                    if (Array.isArray(delta.removed)) {
                        for (const p of delta.removed as unknown[]) {
                            if (typeof p === 'string') entries.delete(p);
                        }
                    }
                    add(delta);
                }
                const rawName = (delta ?? docs[0].d).name;
                const name = typeof rawName === 'string' ? rawName : '';
                const writtenAt = Math.max(...docs.map(({ d }) => (typeof d.writtenAt === 'number' ? d.writtenAt : 0)));
                this.remote.set(id, { name, writtenAt, files, entries });
                mutated = true;
            } catch (e) {
                console.warn('Enhanced Canvas OCR: reading shared image text failed; keeping the last read', id, e);
            }
        }
        if (mutated) this.hooks.onMutate();
    }

    /** Writes this device's shared file DELAY after the last change (desktop). */
    scheduleShared(): void {
        if (!Platform.isDesktop || !this.hooks.isEnabled()) return;
        if (this.sharedTimer !== null) window.clearTimeout(this.sharedTimer);
        this.sharedTimer = window.setTimeout(() => {
            this.sharedTimer = null;
            // In the save queue: writes never overlap, with each other or with the index's.
            this.hooks.queueWrite(() => this.saveShared());
        }, SHARED_DELAY);
    }

    clearTimer(): void {
        if (this.sharedTimer !== null) window.clearTimeout(this.sharedTimer);
        this.sharedTimer = null;
    }

    /**
     * This device's shared files as on disk, read once per run. A `name` other than this computer's means the id came
     * along in a copied profile (migration, disk or VM clone): this computer takes a new id and leaves those files to
     * the one they belong to.
     */
    private async ownShared(): Promise<OwnShared> {
        const { adapter } = this.app.vault;
        const id = this.storedId;
        const own: OwnShared = { id: id ?? this.newId(), base: new Map(), delta: null, files: new Map() };
        if (!id) return own;
        const list = (await this.listShared()).get(id) ?? [];
        try {
            const deviceName = nodeHostname();
            for (const { path, part } of list) {
                const s = await adapter.stat(path);
                own.files.set(path, s?.mtime ?? -1);
                const d = parseJsonUnknown(await adapter.read(path));
                if (!isRecord(d) || d.v !== 1 || d.device !== id || !isRecord(d.entries)) throw new Error(`damaged: ${path}`);
                if (typeof d.name === 'string' && d.name !== deviceName) {
                    console.debug(`Enhanced Canvas OCR: this device's shared image text file belongs to "${d.name}"; taking a new id.`);
                    return { id: this.newId(), base: new Map(), delta: null, files: new Map() };
                }
                const items: [string, string][] = [];
                for (const [p, e] of Object.entries(d.entries)) {
                    const entry = toOcrEntry(e);
                    if (entry) items.push([p, entryJson(entry)]);
                }
                if (part !== 'new') {
                    for (const [p, j] of items) own.base.set(p, j);
                } else {
                    const removed = Array.isArray(d.removed)
                        ? (d.removed as unknown[]).filter((p): p is string => typeof p === 'string')
                        : [];
                    own.delta = deltaBody(items.map(([p, j]) => `${JSON.stringify(p)}:${j}`), removed);
                }
            }
        } catch (e) {
            // Unknown content: every file counts as changed, so the next write replaces them all.
            console.warn('Enhanced Canvas OCR: reading this device\'s shared image text failed; it will be rewritten', e);
            own.base.clear();
            own.delta = null;
            for (const p of own.files.keys()) own.files.set(p, -1);
        }
        return own;
    }

    /**
     * Writes this device's image entries for other devices (§5.4): normally only the delta, against the base as last
     * written; past DELTA_BYTES, or when a base file is missing or changed, a new base and then an empty delta (that
     * order: a device reading the new base with the old delta still gets every entry). Skipped when nothing changed
     * and the files are as this device left them, so files removed by another device's cleanup come back.
     */
    private async saveShared(): Promise<void> {
        if (!this.hooks.isEnabled() || !Platform.isDesktop) return;
        // A rebuild may have emptied the index; the scan's end schedules this again.
        if (this.hooks.isScanning() || this.hooks.isRebuilding()) return;
        const { adapter } = this.app.vault;
        const index = this.hooks.getIndex();
        try {
            const own = this.own ??= await this.ownShared();
            if (!this.hooks.isEnabled()) return;
            // Snapshot without an await before it, in path order so the same entries give the same text.
            const now = new Map<string, string>();
            for (const p of Object.keys(index).sort()) {
                const e = index[p];
                if (isImagePath(p) && !e.pw) now.set(p, entryJson(e));
            }
            if (!now.size && !own.files.size) return; // nothing read, nothing written yet
            const name = nodeHostname();
            const head = (writtenAt: number) => `{"v":1,"device":${JSON.stringify(own.id)},"name":${JSON.stringify(name)},"writtenAt":${writtenAt},`;
            const deltaPath = this.sharedPath(own.id, 'new');
            const write = async (path: string, text: string) => {
                await adapter.write(path, text);
                own.files.set(path, (await adapter.stat(path))?.mtime ?? -1);
            };
            const unchanged = async (path: string) => {
                const m = (await adapter.stat(path))?.mtime;
                return m !== undefined && m === own.files.get(path);
            };

            const baseFiles = [...own.files.keys()].filter((p) => p !== deltaPath);
            let merge = !baseFiles.length;
            for (const p of baseFiles) if (!merge && !(await unchanged(p))) merge = true;
            if (!merge) {
                const changed: string[] = [];
                for (const [p, j] of now) if (own.base.get(p) !== j) changed.push(`${JSON.stringify(p)}:${j}`);
                const removed = [...own.base.keys()].filter((p) => !now.has(p));
                const body = deltaBody(changed, removed);
                if (body === own.delta && await unchanged(deltaPath)) return;
                const text = `${head(Date.now())}${body}}`;
                if (utf8Bytes(text) <= DELTA_BYTES) {
                    await write(deltaPath, text);
                    own.delta = body;
                    return;
                }
            }
            // Merge: the base in parts of at most PART_BYTES, by path, so one path is in one file.
            const writtenAt = Date.now();
            const parts: string[][] = [[]];
            let size = utf8Bytes(head(writtenAt)) + 16;
            for (const [p, j] of now) {
                const item = `${JSON.stringify(p)}:${j}`, n = utf8Bytes(item) + 1;
                if (parts[parts.length - 1].length && size + n > PART_BYTES) { parts.push([]); size = utf8Bytes(head(writtenAt)) + 16; }
                parts[parts.length - 1].push(item);
                size += n;
            }
            const paths = parts.map((_, i) => this.sharedPath(own.id, i));
            for (let i = 0; i < parts.length; i++) await write(paths[i], `${head(writtenAt)}"entries":{${parts[i].join(',')}}}`);
            own.base = new Map(now);
            for (const p of baseFiles) {
                if (paths.includes(p)) continue;
                if (await adapter.exists(p)) await adapter.remove(p); // fewer parts than before
                own.files.delete(p);
            }
            const empty = deltaBody([], []);
            await write(deltaPath, `${head(writtenAt)}${empty}}`);
            own.delta = empty;
        } catch (e) {
            // The files may be half written: the next write replaces them all instead of diffing against them.
            if (this.own) for (const p of this.own.files.keys()) this.own.files.set(p, -1);
            console.error('Enhanced Canvas OCR: saving the shared image text failed', e);
        }
    }

    /** Part 0 is the base file itself; 'new' is the delta. */
    private sharedPath(id: string, part: number | 'new'): string {
        return normalizePath(`${this.app.vault.configDir}/enhanced-canvas-ocr.${id}${part === 0 ? '' : `.${part}`}.json`);
    }

    /** Deletes other devices' shared files (the cleanup command). Never this device's own. */
    async removeShared(ids: string[]): Promise<number> {
        const { adapter } = this.app.vault;
        let failed = 0;
        let mutated = false;
        for (const id of ids) {
            const d = this.remote.get(id);
            if (!d || id === this.own?.id) continue;
            try {
                for (const p of Object.keys(d.files)) if (await adapter.exists(p)) await adapter.remove(p);
                this.remote.delete(id);
                mutated = true;
            } catch (e) {
                failed++;
                console.error('Enhanced Canvas OCR: removing shared image text failed', id, e);
            } finally {
                // Read again whatever is there next: files synced back with their old mtimes, or the ones left by a failure.
                this.sharedSeen.delete(id);
            }
        }
        if (mutated) this.hooks.onMutate();
        if (this.hooks.inCoreSearch()) this.hooks.setCoreSearch();
        return failed;
    }

    /** Deletes this device's own shared files on turnOff(). */
    async deleteOwnFiles(): Promise<void> {
        const id = this.storedId;
        if (!Platform.isDesktop || !id) return;
        const { adapter } = this.app.vault;
        try {
            for (const { path } of (await this.listShared()).get(id) ?? []) await adapter.remove(path);
        } catch (e) {
            console.error('Enhanced Canvas OCR: removing this device\'s shared image text failed', e);
        }
    }

    /** Releases all shared-device caches and state (used on turnOff()). */
    clearAll(): void {
        this.remote.clear();
        this.sharedSeen.clear();
        this.own = null;
    }

    /**
     * The entry search and display use for `path` (§5.4): this device's own if it matches the file's mtime; else a
     * shared one that matches, the latest written; else the latest written shared one; else this device's.
     */
    entryOf(index: OcrIndex, path: string, file?: TAbstractFile | null): OcrEntry | null {
        const local = index[path];
        if (!this.remote.size) return local ?? null;
        const f = file !== undefined ? file : this.app.vault.getAbstractFileByPath(path);
        const m = f instanceof TFile ? f.stat.mtime : undefined;
        if (local && local.m === m) return local;
        let best: SharedEntry | null = null, bestMatches = false;
        for (const d of this.remote.values()) {
            const s = d.entries.get(path);
            if (!s) continue;
            const matches = s.e.m === m;
            if (!best || (matches && !bestMatches) || (matches === bestMatches && s.w > best.w)) {
                best = s;
                bestMatches = matches;
            }
        }
        return best?.e ?? local ?? null;
    }

    /** Whether any entry, this device's or shared, exists for `path`. */
    hasEntry(index: OcrIndex, path: string): boolean {
        if (path in index) return true;
        for (const d of this.remote.values()) if (d.entries.has(path)) return true;
        return false;
    }

    /** Every path with an entry, this device's or shared. */
    entryPaths(index: OcrIndex): Set<string> {
        const paths = new Set(Object.keys(index));
        for (const d of this.remote.values()) for (const p of d.entries.keys()) paths.add(p);
        return paths;
    }

    /** A phone with no image text from any computer yet: the search modal says where it comes from. */
    waitingForImages(index: OcrIndex): boolean {
        return !Platform.isDesktop && !this.remote.size && !Object.keys(index).some(isImagePath);
    }
}

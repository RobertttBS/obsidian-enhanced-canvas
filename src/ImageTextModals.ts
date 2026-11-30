import {
    App,
    ButtonComponent,
    HoverParent,
    HoverPopover,
    Modal,
    Notice,
    Platform,
    requireApiVersion,
    setIcon,
    Setting,
    SuggestModal,
    TFile,
} from 'obsidian';
import { isCanvasView } from './CanvasUtils';
import {
    drawOcrBoxes,
    FileKind,
    ImageTextResult,
    ImageTextSearchResult,
    isImageFile,
    KIND_LABELS,
    PAGE,
    SharedDevice,
} from './OcrTypes';
import { normalizeText } from './utils';

export interface ImageTextModalHost {
    readonly app: App;
    readonly isIndexing: boolean;
    readonly waitingForImages: boolean;
    readonly version: number;
    readonly inCoreSearch: boolean;
    readonly remoteDevices: ReadonlyMap<string, SharedDevice>;
    search(input: string, kind?: FileKind): ImageTextSearchResult;
    backlinks(): Map<string, string[]>;
    refLine(source: string, imagePath: string): number;
    lockedPdfs(): TFile[];
    unlockPdf(file: TFile, password: string): Promise<'ok' | 'wrong' | 'failed'>;
    setCoreSearch(): void;
    removeShared(ids: string[]): Promise<number>;
}

/** Last row when results are cut: choosing it shows the next PAGE in place. */
type ShowMore = { more: number };
type ModalRow = ImageTextResult | ShowMore;
const isShowMore = (r: ModalRow): r is ShowMore => 'more' in r;

type ChooserLike = { chooser?: { setSelectedItem?(i: number, scroll: boolean): void } };

/**
 * Leaves a pinned Hover Editor popover open. hide() is internal API; Hover Editor's popover
 * ignores unload() and closes only on hide().
 */
export const closePopover = (p: HoverPopover | null) => {
    const he = p as { hide?: () => void; isPinned?: boolean } | null;
    if (he?.isPinned) return;
    if (he?.hide) he.hide(); else p?.unload();
};

export class ImageTextModal extends SuggestModal<ModalRow> implements HoverParent {
    private popover: HoverPopover | null = null;
    /** Run on close: a popover kept open (pinned) must not hold this modal or stay lifted. */
    private undos: (() => void)[] = [];
    get hoverPopover() { return this.popover; }
    /**
     * Tags the popover so styles.css lifts only this modal's popovers above it. Hover Editor keeps
     * its popovers open while any `body>.modal-container` exists, so mouse-out never closes them
     * over this modal. Its own hover tracking is fine: hide just this modal's container from that
     * check (internal API; core Page preview needs nothing).
     */
    set hoverPopover(p: HoverPopover | null) {
        if (p === this.popover) return; // already wrapped
        this.popover = p;
        if (!p) return;
        // A microtask, in case the popover assigns itself before it creates hoverEl.
        queueMicrotask(() => p.hoverEl?.addClass('ec-ocr-popover'));
        this.undos.push(() => p.hoverEl?.removeClass('ec-ocr-popover'));
        const he: { hoverEl?: HTMLElement; shouldShowSelf?: () => boolean } = p;
        const own = he.shouldShowSelf, container = this.containerEl;
        if (!he.hoverEl?.hasClass('hover-editor') || !own) return;
        he.shouldShowSelf = () => {
            container.removeClass('modal-container');
            try { return Boolean(own.call(he)); } finally { container.addClass('modal-container'); }
        };
        this.undos.push(() => { he.shouldShowSelf = own; });
    }

    private backlinks: Map<string, string[]>;
    private countEl: HTMLElement;
    private filterEl: HTMLElement; // hidden until there's a query: no results, nothing to filter
    private kind: FileKind = 'all'; // every open starts at All, so a forgotten filter never hides results
    private kindButtons = new Map<FileKind, { button: HTMLButtonElement; count: HTMLElement }>();
    // Paging: 'all' results are cached by (query, index version) so tab switches and "Show more" never rescan unchanged index state.
    private lastKey = '';
    private allCache: ({ query: string; version: number } & ImageTextSearchResult) | null = null;
    private shown = PAGE;

    constructor(private host: ImageTextModalHost) {
        super(host.app);
        this.backlinks = host.backlinks();
        this.setPlaceholder('Search text inside images and PDFs: words, OR, "exact phrase"');
        this.modalEl.addClass('ec-ocr-modal'); // styles.css lifts page previews above this modal
        // modal's own document (pop-out windows)
        const filterEl = this.filterEl = this.modalEl.createDiv('ec-ocr-filter');
        const segmentEl = filterEl.createDiv('ec-ocr-segment');
        for (const kind of Object.keys(KIND_LABELS) as FileKind[]) {
            const button = segmentEl.createEl('button', { cls: 'ec-ocr-filter-button', text: KIND_LABELS[kind] });
            const count = button.createSpan('ec-ocr-filter-count');
            button.toggleClass('is-active', kind === this.kind);
            // Keep focus in the input: mousedown would otherwise take it before click.
            button.addEventListener('mousedown', (e) => e.preventDefault());
            button.addEventListener('click', () => this.setKind(kind));
            this.kindButtons.set(kind, { button, count });
        }
        // Compact view: CSS hides thumbnails (lazy images then never load) and keeps one match line.
        // Not remembered: a view toggle, one click away.
        const compactButton = filterEl.createDiv('clickable-icon ec-ocr-compact-toggle');
        const setCompact = (on: boolean) => {
            this.modalEl.toggleClass('ec-ocr-compact', on);
            setIcon(compactButton, on ? 'copy-plus' : 'copy-minus');
            compactButton.setAttribute('aria-label', on ? 'Show thumbnails' : 'Hide thumbnails');
        };
        setCompact(false);
        compactButton.addEventListener('mousedown', (e) => e.preventDefault());
        compactButton.addEventListener('click', () => setCompact(!this.modalEl.hasClass('ec-ocr-compact')));
        this.countEl = this.modalEl.createDiv('ec-ocr-count');
        filterEl.hide();
        this.resultContainerEl.before(filterEl, this.countEl);
    }

    private setKind(kind: FileKind) {
        this.kind = kind;
        for (const [k, { button }] of this.kindButtons) button.toggleClass('is-active', k === kind);
        // SuggestModal has no public refresh: an input event re-runs getSuggestions.
        this.inputEl.dispatchEvent(new Event('input'));
        this.inputEl.focus();
    }

    getSuggestions(query: string): ModalRow[] {
        const key = `${this.kind}\n${query}`;
        // Every call redraws the rows, and a removed row fires no mouseleave.
        closePopover(this.hoverPopover);
        this.hoverPopover = null;
        if (this.lastKey !== key) {
            this.shown = PAGE; // a new query or filter starts from the top again
            this.lastKey = key;
        }
        const version = this.host.version;
        if (!this.allCache || this.allCache.query !== query || this.allCache.version !== version) {
            this.allCache = { query, version, ...this.host.search(query, 'all') };
        }
        const { results: allResults, counts } = this.allCache;
        const results = this.kind === 'all'
            ? allResults
            : allResults
                .filter((r) => r.kind === this.kind)
                .map((r, i) => ({ ...r, n: i + 1 }));
        const total = results.length;
        const page: ModalRow[] = results.slice(0, this.shown);
        if (total > this.shown) page.push({ more: total - this.shown });
        this.limit = page.length; // SuggestModal cuts at `limit`
        const hasQuery = !!query.trim();
        this.filterEl.toggle(hasQuery);
        for (const [k, { count }] of this.kindButtons) count.setText(hasQuery ? String(counts[k]) : '');
        const count = !hasQuery ? ''
            : total > this.shown ? `Showing ${this.shown} of ${total} results; add words or pick a type to narrow them`
            : `${total} result${total === 1 ? '' : 's'}`;
        // Before the index is complete, "no results" may just mean "not read yet".
        const indexing = this.host.isIndexing ? `Still reading ${Platform.isDesktop ? 'images and PDFs' : 'PDFs'}; results may be incomplete.` : '';
        const waiting = this.host.waitingForImages
            ? 'No image text has reached this device yet: a computer with this plugin reads the images, and sync brings the text here.'
            : '';
        this.countEl.setText([count, indexing, waiting].filter(Boolean).join(' · '));
        return page;
    }

    /** "Show more" adds a page without closing; anything else opens as usual. */
    selectSuggestion(row: ModalRow, evt: MouseEvent | KeyboardEvent) {
        if (!isShowMore(row)) return super.selectSuggestion(row, evt);
        const first = this.shown, top = this.resultContainerEl.scrollTop;
        this.shown += PAGE;
        // Redraws the whole list (SuggestModal has no append), then puts the view back where it was
        // and selects the first new result. Browser scroll anchoring keeps it there as thumbnails load.
        this.inputEl.dispatchEvent(new Event('input'));
        this.resultContainerEl.scrollTop = top;
        // ponytail: chooser is private Obsidian API; without it selection resets to the first row.
        (this as unknown as ChooserLike).chooser?.setSelectedItem?.(first, false);
        this.resultContainerEl.children[first]?.scrollIntoView({ block: 'nearest' });
    }

    renderSuggestion(item: ModalRow, el: HTMLElement) {
        if (isShowMore(item)) {
            el.addClass('ec-ocr-more');
            el.setText(`Show ${Math.min(PAGE, item.more)} more (${item.more} remaining)`);
            return;
        }
        const { path, hits, terms, n } = item;
        // search() keeps only existing files, but a cached page can outlive a delete or rename.
        const file = this.app.vault.getAbstractFileByPath(path);
        // Page preview, as in core Search: source 'search' follows that entry's Mod-key setting.
        // ponytail: a PDF previews at its first match's page; a '#' in any file name breaks the link.
        const page = hits[0]?.length === 2 ? `#page=${hits[0][1]}` : '';
        if (file) el.addEventListener('mouseover', (event) => this.app.workspace.trigger('hover-link', {
            event, source: 'search', hoverParent: this, targetEl: el, linktext: path + page, sourcePath: '',
        }));
        const row = el.createDiv('ec-ocr-result');
        const thumb = row.createDiv('ec-ocr-thumb');
        const isImage = isImageFile(file);
        if (isImage) {
            thumb.createEl('img', { attr: { src: this.app.vault.getResourcePath(file), loading: 'lazy' } });
            drawOcrBoxes(thumb, hits);
        } else setIcon(thumb, 'file-text');

        const meta = row.createDiv('ec-ocr-meta');
        const name = meta.createDiv('ec-ocr-name');
        setIcon(name.createSpan('ec-ocr-kind-icon'), isImage ? 'image' : 'file-text'); // compact view only
        name.appendText(`${n}. ${file?.name ?? path.split('/').pop()}`);
        for (const l of hits.slice(0, 3)) {
            const line = meta.createDiv('ec-ocr-line');
            if (l.length === 2) line.createSpan({ cls: 'ec-ocr-page', text: `p. ${l[1]} ` });
            markWords(line, l[0], terms);
        }
        const notes = this.backlinks.get(path);
        if (notes) meta.createDiv({ cls: 'ec-ocr-notes', text: '↳ ' + notes.map((notePath) => notePath.split('/').pop()?.replace(/\.md$/, '')).join(', ') });
    }

    onClose() {
        super.onClose();
        closePopover(this.hoverPopover); // a popover left open would float over the workspace
        this.hoverPopover = null;
        for (const undo of this.undos) undo();
        this.undos = [];
    }

    /**
     * A PDF opens at the page of its first match. An image opens the note that embeds it, at
     * the embed's line (a canvas zooms to the image card); else the image itself.
     */
    onChooseSuggestion(row: ModalRow) {
        if (isShowMore(row)) return; // handled in selectSuggestion
        void this.openRow(row);
    }

    private async openRow(row: ImageTextResult) {
        const { path, hits } = row;
        const first = hits[0];
        if (first?.length === 2) {
            // Not openLinkText: it splits the path at the first '#', which a file name may contain.
            const pdf = this.app.vault.getAbstractFileByPath(path);
            if (pdf instanceof TFile) await this.app.workspace.getLeaf(false).openFile(pdf, { eState: { subpath: `#page=${first[1]}` } });
            return;
        }
        const note = this.backlinks.get(path)?.[0];
        const file = this.app.vault.getAbstractFileByPath(note ?? path);
        if (!(file instanceof TFile)) return;
        const leaf = this.app.workspace.getLeaf(false);
        const isCanvas = file.extension === 'canvas';
        await leaf.openFile(file, note && !isCanvas ? { eState: { line: this.host.refLine(note, path) } } : {});
        if (!isCanvas) return;
        const canvas = isCanvasView(leaf.view) ? leaf.view.canvas : null;
        // ponytail: first card showing the image; an image embedded inside a text card isn't found.
        const node = canvas && [...canvas.nodes.values()].find((n) => n.filePath === path);
        if (node) canvas.zoomToBbox(node.getBBox());
    }
}

/**
 * One row per locked PDF, each with its own password. A password that opens one is also tried on the rest:
 * PDFs often share one (bank statements), but that isn't assumed.
 */
export class PdfUnlockModal extends Modal {
    private busy = false;

    constructor(private host: ImageTextModalHost) {
        super(host.app);
    }

    onOpen() {
        this.setTitle('Unlock password-protected PDFs');
        const { contentEl } = this;
        const files = this.host.lockedPdfs();
        if (!files.length) {
            contentEl.createEl('p', { text: 'No password-protected PDFs are waiting to be unlocked.' });
            return;
        }
        contentEl.createEl('p', { text: 'Enter a PDF\'s password once to make its text searchable. A password that opens one PDF is tried on the others too. The password isn\'t saved; the text stays in the index, also through "Rebuild image and PDF text index", until the PDF changes.' });
        contentEl.createEl('p', { cls: 'mod-warning', text: 'The text of an unlocked PDF is stored unencrypted in this device\'s index (Obsidian\'s app data, outside your vault).' });

        const folder = (f: TFile) => (f.parent && !f.parent.isRoot() ? f.parent.path : '');
        const pending = new Map<TFile, Setting>();
        const done = (f: TFile, row: Setting) => {
            pending.delete(f);
            row.controlEl.empty();
            row.setDesc(folder(f)); // clears an earlier "Wrong password."
            row.descEl.removeClass('mod-warning');
            row.controlEl.createSpan({ text: '✓ Unlocked' });
        };
        for (const f of files) {
            const row = new Setting(contentEl).setName(f.name).setDesc(folder(f));
            pending.set(f, row);
            let inputEl: HTMLInputElement | null = null;
            let button: ButtonComponent | null = null;
            const submit = async () => {
                if (!inputEl || !button) return;
                const pw = inputEl.value;
                if (!pw || this.busy) return;
                const currentInput = inputEl;
                const currentButton = button;
                this.busy = true;
                for (const r of pending.values()) r.setDisabled(true); // reading a large PDF takes a moment
                currentButton.setButtonText('Unlocking…');
                let unlocked = false, failed = false;
                try {
                    const r = await this.host.unlockPdf(f, pw);
                    if (r !== 'ok') {
                        row.setDesc(r === 'wrong' ? 'Wrong password.' : 'Couldn\'t read this PDF. See the developer console (Ctrl+Shift+I).');
                        row.descEl.addClass('mod-warning');
                        failed = true;
                        return;
                    }
                    unlocked = true;
                    done(f, row);
                    for (const [other, otherRow] of [...pending]) {
                        if (await this.host.unlockPdf(other, pw) === 'ok') done(other, otherRow);
                    }
                    if (!pending.size) new Notice('Enhanced Canvas: every password-protected PDF is unlocked and searchable.');
                } finally {
                    this.busy = false;
                    for (const r of pending.values()) r.setDisabled(false);
                    if (pending.has(f)) currentButton.setButtonText('Unlock');
                    if (failed) currentInput.select(); // after re-enabling: a disabled input can't take focus
                    if (unlocked && this.host.inCoreSearch) this.host.setCoreSearch(); // open Search shows the new text
                }
            };
            row.addText((t) => {
                const inp = inputEl = t.inputEl;
                inp.type = 'password';
                t.setPlaceholder('Password');
                inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') void submit(); });
            });
            row.addButton((b) => { button = b; b.setButtonText('Unlock').setCta().onClick(() => void submit()); });
        }
    }

    onClose() {
        this.contentEl.empty();
    }
}

/** "Remove image text from other devices…": one row per other device's shared files, removed only when ticked. */
export class SharedCleanupModal extends Modal {
    constructor(private host: ImageTextModalHost) {
        super(host.app);
    }

    onOpen() {
        this.setTitle('Remove image text from other devices');
        const { contentEl } = this;
        const devices = [...this.host.remoteDevices].sort((a, b) => b[1].writtenAt - a[1].writtenAt);
        if (!devices.length) {
            contentEl.createEl('p', { text: 'No image text from other devices is in this vault.' });
            return;
        }
        contentEl.createEl('p', { text: 'Each computer that reads images shares their text with your other devices. Remove the ones you no longer use. A computer still in use writes its text again the next time it reads images.' });
        const picked = new Set<string>();
        let button: ButtonComponent | null = null;
        for (const [id, d] of devices) {
            const n = d.entries.size;
            new Setting(contentEl)
                .setName(d.name || 'Unnamed device')
                .setDesc(`Last written ${new Date(d.writtenAt).toLocaleString()} · ${n} image${n === 1 ? '' : 's'}`)
                .addToggle((t) => t.onChange((on) => {
                    if (on) picked.add(id); else picked.delete(id);
                    button?.setDisabled(!picked.size);
                }));
        }
        new Setting(contentEl).addButton((b) => {
            button = b;
            // setDestructive is 1.13+. Older versions: the class setWarning() (deprecated) adds.
            if (requireApiVersion('1.13.0')) b.setDestructive(); else b.buttonEl.addClass('mod-warning');
            b.setButtonText('Remove').setDisabled(true).onClick(async () => {
                b.setDisabled(true);
                const failed = await this.host.removeShared([...picked]);
                new Notice(failed
                    ? 'Enhanced Canvas: couldn\'t remove some of the image text. See the developer console (Ctrl+Shift+I).'
                    : 'Enhanced Canvas: removed the image text of the selected devices.');
                this.close();
            });
        });
    }

    onClose() {
        this.contentEl.empty();
    }
}

export function markWords(el: HTMLElement, text: string, words: string[]) {
    const n = normalizeText(text);
    // ponytail: assumes NFKC keeps string length; a rare ligature shifts the mark by a char.
    for (let i = 0; i < text.length;) {
        const w = words.find((word) => n.startsWith(word, i));
        if (w) { el.createEl('mark', { text: text.slice(i, i + w.length) }); i += w.length; }
        else { el.appendText(text[i]); i++; }
    }
}

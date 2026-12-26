import {
	EventRef,
	Menu,
	Plugin,
	TFile,
} from 'obsidian';
import { Canvas, CanvasNode } from 'Canvas';
import { CanvasExploder } from './src/CanvasExploder';
import { SendToCanvas } from './src/SendToCanvas';
import { CanvasTagImport } from './src/CanvasTagImport';
import { CanvasFind } from './src/CanvasFind';
import { ImageTextSearch } from './src/ImageTextSearch';
import { EnhancedCanvasSettings, DEFAULT_SETTINGS } from './src/settings';
import { isVersionNewer } from './src/utils';
import { ReleaseNotesModal } from './src/ReleaseNotesModal';
import { registerCalloutImageResize } from './src/CalloutImageResize';
import { getActiveCanvas, isRecord } from './src/CanvasUtils';
import { FrontmatterSync, JsonNodeRef } from './src/FrontmatterSync';
import { EdgeLabelProperties } from './src/EdgeLabelProperties';
import {
	createMissingEdgesFromLinks,
	deleteEdges,
	optimizeEdgesBetweenSelectedNodes,
} from './src/CanvasEdges';
import {
	registerCanvasDefaultNodeSize,
	registerCanvasNodeAutoHeightPatcher,
	registerFocusCanvas,
	registerStackedTabScrollFix,
} from './src/CanvasEnhancements';
import { EnhancedCanvasSettingTab } from './src/SettingsTab';

const CUSTOM_CSS_CLASS = 'enhanced-canvas-enabled';

function sanitizeSettings(raw: unknown): EnhancedCanvasSettings {
	// Unknown keys survive: data.json syncs between devices that may run other plugin versions.
	const next: EnhancedCanvasSettings & Record<string, unknown> = Object.assign({}, DEFAULT_SETTINGS, isRecord(raw) ? raw : {});
	// Every setting is a primitive: a wrong type (or a non-finite number) falls back to its default.
	for (const [key, def] of Object.entries(DEFAULT_SETTINGS)) {
		const value = next[key];
		if (typeof value !== typeof def || (typeof value === 'number' && !Number.isFinite(value))) next[key] = def;
	}
	return next;
}

export default class EnhancedCanvas extends Plugin {
	public exploder: CanvasExploder = new CanvasExploder(this);
	public sendToCanvas: SendToCanvas = new SendToCanvas(this);
	public canvasTagImport: CanvasTagImport = new CanvasTagImport(this);
	public imageText: ImageTextSearch = new ImageTextSearch(this);
	public frontmatterSync: FrontmatterSync = new FrontmatterSync(this);
	public edgeLabels: EdgeLabelProperties = new EdgeLabelProperties(this);
	public settings: EnhancedCanvasSettings = { ...DEFAULT_SETTINGS };
	private unloaded = false;

	/** Delegated to `FrontmatterSync` so external callers (e.g. `SendToCanvas`) stay decoupled. */
	addProperty(node: JsonNodeRef, canvasFile: TFile): void {
		this.frontmatterSync.addProperty(node, canvasFile);
	}

	private ifActiveViewIsCanvas = (commandFn: (canvas: Canvas) => void) => (checking: boolean): boolean | void => {
		const canvas = getActiveCanvas(this.app);
		if (!canvas) {
			return checking ? false : undefined;
		}

		if (checking) return true;
		return commandFn(canvas);
	};

	/** Applies or removes the body CSS class that gates the optional visual styles. */
	toggleCSSClass(enabled: boolean): void {
		// Main window only: popouts mirror its body classes.
		this.app.workspace.containerEl.ownerDocument.body.toggleClass(CUSTOM_CSS_CLASS, enabled);
	}

	/**
	 * Patching Canvas internals needs a live Canvas leaf, which may not exist
	 * at load time. Runs `patch` now and again on every workspace change that
	 * could introduce one, until it reports success — then detaches the retry
	 * listeners so the patch can't run twice (see CLAUDE.md). The listeners
	 * are also registered for unload cleanup, so a patch that never succeeds
	 * leaks nothing.
	 */
	registerLazyPatcher(patch: () => boolean): void {
		let patched = false;
		let leafEvent: EventRef | null = null;
		let layoutEvent: EventRef | null = null;

		const tryToPatch = () => {
			if (this.unloaded || patched || !patch()) return;
			patched = true;
			if (leafEvent) this.app.workspace.offref(leafEvent);
			if (layoutEvent) this.app.workspace.offref(layoutEvent);
		};

		leafEvent = this.app.workspace.on('active-leaf-change', tryToPatch);
		layoutEvent = this.app.workspace.on('layout-change', tryToPatch);
		this.registerEvent(leafEvent);
		this.registerEvent(layoutEvent);
		this.app.workspace.onLayoutReady(tryToPatch);
		tryToPatch();
	}

	/**
	 * Registers all core plugin features and schedules deferred vault sync
	 * after workspace layout settles.
	 */
	async onload(): Promise<void> {
		this.unloaded = false;
		await this.loadSettings();
		this.checkReleaseNotes();

		this.addSettingTab(new EnhancedCanvasSettingTab(this.app, this));
		this.toggleCSSClass(this.settings.enableCustomCSS);

		this.registerPluginCommands();
		this.frontmatterSync.register();
		this.edgeLabels.register();
		registerFocusCanvas(this);
		this.registerCanvasExploder();
		this.canvasTagImport.register();
		new CanvasFind(this).register();
		this.imageText.register();
		registerCanvasNodeAutoHeightPatcher(this);
		registerCanvasDefaultNodeSize(this);
		registerCalloutImageResize(this);
		registerStackedTabScrollFix(this);
	}

	checkReleaseNotes(): void {
		try {
			const currentVersion = this.manifest.version;
			const previousVersion = this.settings.previousRelease;

			const isNewInstall = previousVersion === "0.0.0" || !previousVersion;

			if (this.settings.showReleaseNotes) {
				if (isNewInstall || isVersionNewer(currentVersion, previousVersion)) {
					new ReleaseNotesModal(
						this.app,
						this,
						currentVersion,
						isNewInstall
					).open();
				}
			}
		} catch (e: unknown) {
			console.error("Failed to show release notes:", e);
		}
	}

	async loadSettings(): Promise<void> {
		const raw: unknown = await this.loadData();
		this.settings = sanitizeSettings(raw);
		// 1.0.41 turns image results in core Search on by default. Every save writes the whole object, so existing
		// users have the old default (false) saved: turn it on once. A flag, not previousRelease: that one only
		// moves when the release notes modal closes, and never with showReleaseNotes off.
		if (!this.settings.coreSearchTurnedOn) {
			this.settings.imageTextInCoreSearch = true;
			this.settings.coreSearchTurnedOn = true;
			await this.saveSettings();
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/**
	 * Registers all plugin commands, making them available in the
	 * Obsidian command palette.
	 */
	private registerPluginCommands(): void {
		this.addCommand({
			id: 'optimize-edges',
			name: 'Adjust edges with shortest path',
			checkCallback: this.ifActiveViewIsCanvas((canvas) => {
				optimizeEdgesBetweenSelectedNodes(canvas);
			}),
		});

		this.addCommand({
			id: 'delete-edges',
			name: 'Delete edges between selected cards',
			checkCallback: this.ifActiveViewIsCanvas((canvas) => {
				deleteEdges(canvas);
			}),
		});

		this.addCommand({
			id: 'add-link-and-optimize-edge',
			name: 'Add edges according to the links in notes',
			checkCallback: this.ifActiveViewIsCanvas((canvas) => {
				createMissingEdgesFromLinks(this.app, canvas);
				optimizeEdgesBetweenSelectedNodes(canvas);
			}),
		});

		this.addCommand({
			id: 'edge-labels-to-properties',
			name: 'Update note properties from edge labels',
			checkCallback: this.ifActiveViewIsCanvas((canvas) => {
				const file = canvas.view?.file;
				if (file) void this.edgeLabels.syncCanvasFile(file, true, canvas.getData());
			}),
		});

		this.addCommand({
			id: 'remove-canvas-property',
			name: 'Remove the property of all cards in current Canvas',
			checkCallback: this.ifActiveViewIsCanvas((canvas) => {
				void this.frontmatterSync.removeAllProperty(canvas, canvas.getData());
			}),
		});

		this.addCommand({
			id: "send-to-canvas",
			name: "Send to Canvas",
			callback: () => {
				this.sendToCanvas.handleSendToCanvas();
			},
		});

		this.addCommand({
			id: "send-to-selected-canvas",
			name: "Send to Selected Canvas",
			callback: () => {
				this.sendToCanvas.handleSendToSelectedCanvas();
			},
		});

		this.addCommand({
			id: "show-feature-guide",
			name: "Show feature guide",
			callback: () => {
				new ReleaseNotesModal(this.app, this, this.manifest.version, false).open();
			},
		});

		this.addCommand({
			id: "clear-selected-canvas-file",
			name: "Clear selected Canvas file",
			callback: () => {
				this.sendToCanvas.clearSelectedCanvas();
			},
		});
	}

	private registerCanvasExploder(): void {
		// Right-click while editing a card.
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu: Menu) => {
				this.exploder.checkAndAddMenu(menu, "Split by headings");
			})
		);

		// Right-click on a file or text node. Not file-menu: that also fires in the
		// file explorer and would act on whatever canvas node happens to be selected.
		this.registerEvent(
			this.app.workspace.on("canvas:node-menu", (menu: Menu, node: CanvasNode) => {
				this.exploder.addNodeMenu(menu, node);
			})
		);
	}

	/**
	 * Performs a comprehensive cleanup on all markdown notes when the plugin
	 * is unloaded, ensuring any custom properties or data managed by this
	 * plugin are removed from the vault.
	 */
	onunload(): void {
		this.unloaded = true;
		this.toggleCSSClass(false);

		this.sendToCanvas.clearSelectedCanvas(false);
		// Not awaited by Obsidian; the next instance's onload waits for it.
		window.enhancedCanvasCleanup = this.frontmatterSync.onUnload();
	}
}

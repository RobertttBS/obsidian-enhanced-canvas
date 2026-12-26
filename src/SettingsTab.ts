import {
	App,
	Notice,
	Platform,
	PluginSettingTab,
	Setting,
	requireApiVersion,
} from 'obsidian';
import type EnhancedCanvas from '../main';
import { applyDefaultNodeSizeToAllOpenCanvases } from './CanvasEnhancements';
import { ImageTextSearch } from './ImageTextSearch';

export const MIN_NODE_DIMENSION = 50;
export const MAX_NODE_DIMENSION = 5000;
export const MIN_AUTO_RESIZE_HEIGHT = 100;
export const MAX_AUTO_RESIZE_HEIGHT = 5000;

type DimensionSettingKey =
	| 'defaultTextNodeWidth'
	| 'defaultTextNodeHeight'
	| 'defaultFileNodeWidth'
	| 'defaultFileNodeHeight';

// Subset of Obsidian 1.13's SettingDefinitionItem, so display() can render the
// same list on older versions. A row has either `render` or `control`, never
// both — mirrors SettingDefinitionRender | SettingDefinitionControl.
type SettingDef = { name: string; desc: string } & (
	| { render: (setting: Setting) => void; control?: never }
	| { control: { type: 'toggle'; key: 'autoResizeOnSplit' | 'chooseHeadingLevelOnSplit' | 'enableEdgeLabelProperties' }; render?: never }
);
type SettingGroupDef = { type: 'group'; heading: string; items: SettingDef[] };

/** Settings tab UI for Enhanced Canvas. */
export class EnhancedCanvasSettingTab extends PluginSettingTab {
	plugin: EnhancedCanvas;

	constructor(app: App, plugin: EnhancedCanvas) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private bindFrontmatterToggle = (setting: Setting) => {
		setting.addToggle((toggle) =>
			toggle
				.setValue(this.plugin.settings.enableFrontmatter)
				.onChange(async (value) => {
					if (!value) {
						// Disable first so live canvas handlers can't re-add
						// properties mid-sweep; the sweep ignores the setting.
						this.plugin.settings.enableFrontmatter = false;
						await this.plugin.saveSettings();

						const failedFiles = await this.plugin.frontmatterSync.cleanupCanvasProperties();
						if (failedFiles.length > 0) {
							new Notice(`Failed to clean up properties for ${failedFiles.length} notes. Check console.`);
							this.plugin.settings.enableFrontmatter = true;
							await this.plugin.saveSettings();
							toggle.setValue(true);
						}
						return;
					}

					this.plugin.settings.enableFrontmatter = value;
					await this.plugin.saveSettings();
					// Fill the properties now, not on the next load. Skip the cache:
					// right after turning it off, it still shows the removed keys.
					await this.plugin.frontmatterSync.syncAllCanvasProperties(true);
				})
		);
	};

	private bindCustomCSSToggle = (setting: Setting) => {
		setting.addToggle((toggle) =>
			toggle
				.setValue(this.plugin.settings.enableCustomCSS)
				.onChange(async (value) => {
					this.plugin.settings.enableCustomCSS = value;
					await this.plugin.saveSettings();
					this.plugin.toggleCSSClass(value);
				})
		);
	};

	private bindDimensionInput = (key: DimensionSettingKey) => (setting: Setting) => {
		setting.addText((text) =>
			text
				.setValue(String(this.plugin.settings[key]))
				.onChange(async (raw) => {
					const n = Number.parseInt(raw, 10);
					if (!Number.isFinite(n)) return;
					if (n < MIN_NODE_DIMENSION || n > MAX_NODE_DIMENSION) return;
					this.plugin.settings[key] = n;
					await this.plugin.saveSettings();
					applyDefaultNodeSizeToAllOpenCanvases(this.plugin.app, this.plugin.settings);
				})
		);
	};

	private bindImageTextToggle = (setting: Setting) => {
		setting.addToggle((toggle) =>
			toggle
				.setValue(this.plugin.settings.enableImageTextSearch)
				.onChange(async (value) => {
					this.plugin.settings.enableImageTextSearch = value;
					await this.plugin.saveSettings();
					if (value) await this.plugin.imageText.enable();
					else await this.plugin.imageText.turnOff();
				})
		);
		// The crash guard turned the system OCR off on this computer (Obsidian was closed while it ran): the only way back
		// after a second time, so it lives here, not in a notice.
		if (this.plugin.imageText.systemKilled) {
			setting.addButton((button) =>
				button
					.setButtonText(`Try ${Platform.isWin ? 'Windows' : 'macOS'} OCR again`)
					.setTooltip('Obsidian was closed while reading images, possibly by security software. It may happen again.')
					.onClick(() => {
						this.plugin.imageText.allowSystemAgain();
						// Also switches OCR engine to System: the dropdown must show it. 1.13+ re-reads the definitions.
						if (requireApiVersion('1.13.0')) this.update(); else this.render();
					})
			);
		}
	};

	// Device-local (localStorage), not data.json: which engine a computer needs isn't shared with the others.
	private bindOcrEngine = (setting: Setting) => {
		const engine = this.plugin.imageText.engine;
		setting.addDropdown((dropdown) => {
			dropdown
				.addOption('builtin', 'Built-in (recommended)')
				.addOption('system', 'Windows OCR')
				.setValue(engine)
				.onChange((value) => {
					if (value !== 'builtin' && value !== 'system') return;
					this.plugin.imageText.setEngine(value);
				});
		});
	};

	private bindCoreSearchToggle = (setting: Setting) => {
		setting.addToggle((toggle) =>
			toggle
				.setValue(this.plugin.settings.imageTextInCoreSearch)
				.onChange(async (value) => {
					this.plugin.settings.imageTextInCoreSearch = value;
					await this.plugin.saveSettings();
					this.plugin.imageText.setCoreSearch();
				})
		);
	};

	private bindMaxAutoResizeHeight = (setting: Setting) => {
		setting.addText((text) =>
			text
				.setValue(String(this.plugin.settings.maxAutoResizeHeight))
				.onChange(async (raw) => {
					const n = Number.parseInt(raw, 10);
					if (!Number.isFinite(n)) return;
					if (n < MIN_AUTO_RESIZE_HEIGHT || n > MAX_AUTO_RESIZE_HEIGHT) return;
					this.plugin.settings.maxAutoResizeHeight = n;
					await this.plugin.saveSettings();
				})
		);
	};

	// Obsidian 1.13.0+: declarative settings definitions (enables settings search).
	getSettingDefinitions(): (SettingDef | SettingGroupDef)[] {
		return [
			{
				name: 'Enable Frontmatter Synchronization',
				desc: 'Adds a "canvas" property and a link for each edge to notes on a Canvas. Turning this off removes them.',
				render: this.bindFrontmatterToggle,
			},
			{
				name: 'Update properties from edge labels',
				desc: 'When a Canvas is saved, an edge labelled "parent" from note A to note B adds a link to B in A\'s "parent" property. Only adds links, never removes them. The command "Update note properties from edge labels" does the same on demand.',
				control: { type: 'toggle', key: 'enableEdgeLabelProperties' },
			},
			{
				name: 'Hide properties in Canvas cards',
				desc: 'Hides the properties panel inside Canvas cards, embedded notes and iframe previews.',
				render: this.bindCustomCSSToggle,
			},
			{
				type: 'group',
				heading: 'Default card size',
				items: [
					{
						name: 'Text card width',
						desc: 'Initial width (px) for new text cards. 50–5000.',
						render: this.bindDimensionInput('defaultTextNodeWidth'),
					},
					{
						name: 'Text card height',
						desc: 'Initial height (px) for new text cards. 50–5000.',
						render: this.bindDimensionInput('defaultTextNodeHeight'),
					},
					{
						name: 'File card width',
						desc: 'Initial width (px) for new file cards. 50–5000.',
						render: this.bindDimensionInput('defaultFileNodeWidth'),
					},
					{
						name: 'File card height',
						desc: 'Initial height (px) for new file cards. 50–5000.',
						render: this.bindDimensionInput('defaultFileNodeHeight'),
					},
				],
			},
			{
				type: 'group',
				heading: 'Split by headings & auto-resize',
				items: [
					{
						name: 'Auto-resize leaf cards on split',
						desc: 'After a split, fits the bottom-level cards to their content and re-lays out the tree.',
						control: { type: 'toggle', key: 'autoResizeOnSplit' },
					},
					{
						name: 'Choose heading level on split',
						desc: 'Ask which heading level to split down to. Deeper headings stay in their parent card.',
						control: { type: 'toggle', key: 'chooseHeadingLevelOnSplit' },
					},
					{
						name: 'Max auto-resize height',
						desc: 'Height cap (px) for cards auto-resized on split; taller content scrolls. Double-click auto-resize isn\'t capped. 100–5000.',
						render: this.bindMaxAutoResizeHeight,
					},
				],
			},
			// Desktop reads images: macOS Vision, Windows OCR, or the built-in OCR (Linux, or Windows by choice).
			// Mobile reads PDFs itself and gets image text from a computer through sync.
			{
				name: 'Search text in images and PDFs',
				desc: !ImageTextSearch.canReadImages
					? 'Search the text in images and PDFs (command, ribbon icon, Find in canvas). PDFs are read on this device; the first run takes a while and continues where it stopped if the app is closed. Image text comes from your computers through sync (enhanced-canvas-ocr files in the config folder). Turning this off deletes the index and any downloaded OCR files on this device.'
					: `Search the text in images (OCR) and PDFs (command, ribbon icon, Find in canvas). Read on this computer, not by an online service. ${Platform.isLinux // Windows: the OCR engine setting below says which engine downloads
						? 'Images need a one-time 60 MB download (you are asked first). '
						: ''}The first run takes a few minutes. Image text is shared with your phones and other computers through sync (enhanced-canvas-ocr files in the config folder). Turning this off deletes, on this computer, the index, the downloaded built-in OCR files and the image text it shared.`,
				render: this.bindImageTextToggle,
			},
			...(ImageTextSearch.canChooseEngine ? [{
				name: 'OCR engine',
				desc: 'Built-in: more accurate, many languages, unaffected by company security software; 60 MB download, slow without a graphics card. Windows OCR: no download, one language, runs PowerShell, which security software may block.',
				render: this.bindOcrEngine,
			}] : []),
			{
				name: 'Show image and PDF results in Search',
				desc: 'Also lists matching images and PDFs in core Search. Needs "Search text in images and PDFs".',
				render: this.bindCoreSearchToggle,
			},
		];
	}

	// Obsidian < 1.13.0 fallback: renders the same definitions imperatively.
	display(): void {
		this.render();
	}

	private render(): void {
		const { containerEl } = this;
		containerEl.empty();

		const add = (def: SettingDef) => {
			const setting = new Setting(containerEl).setName(def.name).setDesc(def.desc);
			def.render?.(setting);
			const key = def.control?.key;
			if (!key) return;
			setting.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings[key])
					.onChange(async (value) => {
						this.plugin.settings[key] = value;
						await this.plugin.saveSettings();
					})
			);
		};

		for (const item of this.getSettingDefinitions()) {
			if (!('items' in item)) { add(item); continue; }
			new Setting(containerEl).setName(item.heading).setHeading();
			item.items.forEach(add);
		}
	}
}

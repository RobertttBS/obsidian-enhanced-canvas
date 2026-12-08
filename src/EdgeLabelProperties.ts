import { Notice, TFile, TAbstractFile, debounce, Debouncer } from 'obsidian';
import type EnhancedCanvas from '../main';
import { frontmatterValueToArray, writeLinkSet } from './FrontmatterSync';
import { generateNonEmbedLink, isRecord, parseJsonUnknown } from './CanvasUtils';

const AUTO_SYNC_DEBOUNCE_MS = 1500;

/** Property names the label can never claim: YAML-hostile or reserved by the plugin. */
function isUsableKey(key: string): boolean {
	return key !== '' && !/[:\n\r#[\]{}|>&*!%@`"',]/.test(key) && key !== 'canvas';
}

/**
 * Turns edge labels into note properties. An edge labelled `parent` that runs
 * from note A to note B adds a link to B in A's `parent` property. Strictly
 * additive: it never removes links, so a mislabelled edge cannot destroy data.
 */
export class EdgeLabelProperties {
	private readonly plugin: EnhancedCanvas;
	private readonly autoSync: Debouncer<[TFile], void>;
	private unloaded = false;

	constructor(plugin: EnhancedCanvas) {
		this.plugin = plugin;
		this.autoSync = debounce((file: TFile) => {
			void this.syncCanvasFile(file, false);
		}, AUTO_SYNC_DEBOUNCE_MS, true);
	}

	register(): void {
		this.unloaded = false;
		this.plugin.register(() => {
			this.unloaded = true;
			this.autoSync.cancel();
		});
		this.plugin.registerEvent(this.plugin.app.vault.on('modify', (file: TAbstractFile) => {
			if (!this.plugin.settings.enableEdgeLabelProperties) return;
			if (file instanceof TFile && file.extension === 'canvas') this.autoSync(file);
		}));
	}

	/** Reads the saved canvas and applies every labelled edge. Returns the number of notes changed. */
	async syncCanvasFile(canvasFile: TFile, notify: boolean, liveData?: unknown): Promise<number> {
		if (this.unloaded) return 0;
		const app = this.plugin.app;

		let raw: unknown = liveData;
		if (raw === undefined) try {
			const content = await app.vault.read(canvasFile);
			if (content.trim() === '') return 0;
			raw = parseJsonUnknown(content);
		} catch (error) {
			console.error('Enhanced Canvas: Failed to read canvas for edge labels', canvasFile.path, error);
			return 0;
		}
		if (!isRecord(raw)) return 0;

		const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
		const edges = Array.isArray(raw.edges) ? raw.edges : [];
		const filePathByNodeId = new Map<string, string>();
		for (const node of nodes) {
			if (isRecord(node) && node.type === 'file' && typeof node.id === 'string' && typeof node.file === 'string') {
				filePathByNodeId.set(node.id, node.file);
			}
		}

		const reserved = new Set(app.vault.getFiles().filter(f => f.extension === 'canvas').map(f => f.basename));
		// source path -> property key -> target paths
		const wanted = new Map<string, Map<string, Set<string>>>();
		let skipped = 0;
		for (const edge of edges) {
			if (!isRecord(edge) || typeof edge.label !== 'string') continue;
			const key = edge.label.trim();
			if (key === '') continue;
			if (!isUsableKey(key) || reserved.has(key)) { skipped++; continue; }
			const from = typeof edge.fromNode === 'string' ? filePathByNodeId.get(edge.fromNode) : undefined;
			const to = typeof edge.toNode === 'string' ? filePathByNodeId.get(edge.toNode) : undefined;
			if (!from || !to || from === to) continue;
			let byKey = wanted.get(from);
			if (!byKey) { byKey = new Map(); wanted.set(from, byKey); }
			let targets = byKey.get(key);
			if (!targets) { targets = new Set(); byKey.set(key, targets); }
			targets.add(to);
		}

		let changed = 0;
		for (const [fromPath, byKey] of wanted) {
			if (this.unloaded) return changed;
			const fromFile = app.vault.getFileByPath(fromPath);
			if (!fromFile || fromFile.extension !== 'md') continue;
			try {
				let touched = false;
				await app.fileManager.processFrontMatter(fromFile, (fm: unknown) => {
					if (!isRecord(fm)) return;
					for (const [key, targetPaths] of byKey) {
						writeLinkSet(fm, key, (links) => {
							for (const targetPath of targetPaths) {
								const target = app.vault.getFileByPath(targetPath);
								if (!target) continue;
								// Resolve existing links so [[B]] and [[folder/B|alias]] both count as present.
								const present = links.some(link => {
									const linkpath = link.replace(/^\[\[(.*)\]\]$/, '$1').split('|')[0]?.split('#')[0]?.trim() ?? '';
									return app.metadataCache.getFirstLinkpathDest(linkpath, fromPath)?.path === targetPath;
								});
								if (!present) { links.push(generateNonEmbedLink(app, target, fromPath)); touched = true; }
							}
							return links;
						});
					}
				});
				if (touched) changed++;
			} catch (error) {
				console.error('Enhanced Canvas: Failed to apply edge labels to', fromPath, error);
			}
		}

		if (notify) {
			const extra = skipped > 0 ? ` ${skipped} label(s) skipped (reserved or invalid property name).` : '';
			new Notice(`Edge labels applied: ${changed} note(s) updated.${extra}`);
		}
		return changed;
	}

	/** Exposed for tests/consumers: normalizes a property value into link strings. */
	static linksOf(value: unknown): string[] {
		return frontmatterValueToArray(value);
	}
}

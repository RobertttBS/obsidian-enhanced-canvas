import {
	Debouncer,
	FileManager,
	TAbstractFile,
	TFile,
	TFolder,
	Vault,
	debounce,
} from 'obsidian';
import { AllCanvasNodeData, CanvasData } from 'obsidian/canvas';
import { around } from 'monkey-around';
import { Canvas, CanvasEdge, CanvasNode } from '../Canvas';
import type EnhancedCanvas from '../main';
import {
	generateNonEmbedLink,
	getAnyCanvas,
	getFrontmatterRecord,
	isRecord,
	parseJsonUnknown,
	stripCanvasExtension,
} from './CanvasUtils';

declare global {
	interface Window {
		/** The unload cleanup still running, handed to the next instance on reload. */
		enhancedCanvasCleanup?: Promise<string[]>;
	}
}

/** A JSON canvas node, narrowed to just the file reference used by the
 * property-mutating methods. Accepts both AllCanvasNodeData (via its
 * string-keyed index signature) and ad-hoc `{ file: '…' }` stubs. */
export interface JsonNodeRef {
	file?: string;
	[key: string]: unknown;
}

/** Normalizes a frontmatter value (missing, string, or array) to a string array. */
export function frontmatterValueToArray(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
	}
	if (typeof value === 'string' && value.trim() !== '') return [value];
	return [];
}

/**
 * Reads a frontmatter link property as an array, applies `mutate`, and writes the
 * result back — preserving scalar-vs-list shape and deleting the key when empty.
 */
export function writeLinkSet(fm: Record<string, unknown>, key: string, mutate: (links: string[]) => string[]): void {
	const existingValue = fm[key];
	const wasString = typeof existingValue === 'string' && existingValue.trim() !== '';
	const next = mutate(frontmatterValueToArray(existingValue));
	if (next.length > 0) {
		fm[key] = next.length === 1 && wasString ? next[0] : next;
	} else {
		delete fm[key];
	}
}

/**
 * '[[folder/Name.canvas|Alias]]' -> 'Name'. Obsidian rewrites frontmatter links
 * on rename — adding a path prefix to disambiguate same-basename canvases, or an
 * alias — so plugin-written canvas links are matched by basename, never by string
 * equality. That is exactly as precise as the per-canvas property keys, which are
 * canvas basenames themselves.
 */
export function canvasLinkBasename(link: string): string {
	const target = link.trim().replace(/^\[\[(.*)\]\]$/, '$1').split('|')[0]?.trim() ?? '';
	const base = target.substring(target.lastIndexOf('/') + 1);
	return stripCanvasExtension(base);
}

/**
 * processFrontMatter serializes keys in object insertion order, so a per-canvas
 * property created before the `canvas` property (e.g. by an edge sync racing the
 * node-add sync) ends up above it in the YAML. Rebuilds the object so `canvas`
 * sits just before the first per-canvas key, leaving other properties in place.
 */
export function ensureCanvasKeyOrder(frontmatter: Record<string, unknown>, canvasKeys: Iterable<string>): void {
	const keys = Object.keys(frontmatter);
	const canvasIndex = keys.indexOf('canvas');
	if (canvasIndex === -1) return;

	const targetKeys = new Set(canvasKeys);
	targetKeys.delete('canvas');
	const firstTargetIndex = keys.findIndex(key => targetKeys.has(key));
	if (firstTargetIndex === -1 || canvasIndex < firstTargetIndex) return;

	const firstTargetKey = keys[firstTargetIndex];
	if (!firstTargetKey) return;

	const values = { ...frontmatter };
	const reordered = keys.filter(key => key !== 'canvas');
	reordered.splice(reordered.indexOf(firstTargetKey), 0, 'canvas');

	for (const key of keys) delete frontmatter[key];
	for (const key of reordered) frontmatter[key] = values[key];
}

function isDeletedFile(file: TFile): boolean {
	return 'deleted' in file && (file as { deleted?: unknown }).deleted === true;
}

type CanvasNodeMutator = (this: Canvas, node: CanvasNode) => unknown;
type CanvasEdgeMutator = (this: Canvas, edge: CanvasEdge) => unknown;
type CanvasClearFn = (this: Canvas) => unknown;
type EdgeUpdateFn = (this: CanvasEdge, ...args: unknown[]) => unknown;
type TrashFileFn = (this: FileManager, file: TAbstractFile) => Promise<void>;
type RenameFileFn = (this: FileManager, file: TAbstractFile, newPath: string) => Promise<void>;

type CanvasPatchTarget = {
	removeNode: CanvasNodeMutator;
	addNode: CanvasNodeMutator;
	removeEdge: CanvasEdgeMutator;
	addEdge: CanvasEdgeMutator;
	clear: CanvasClearFn;
};

type FileManagerPatchTarget = {
	trashFile: TrashFileFn;
	renameFile: RenameFileFn;
};

const EDGE_SYNC_DEBOUNCE_MS = 500;

export class FrontmatterSync {
	private plugin: EnhancedCanvas;
	private unloaded = false;
	private pendingCleanup: Promise<string[]> | undefined = undefined;
	private pendingEdgeUpdates = new Set<CanvasEdge>();
	// Keyed by the .canvas TFile at enqueue time: a tab can switch files or close before the flush,
	// and the TFile's path follows a rename/move, so a renamed canvas is still found.
	private pendingEdgeRemovals = new Map<TFile, { canvas: Canvas; byFrom: Map<string, Set<string>> }>();
	private flushEdgeUpdates: Debouncer<[], void>;
	private flushEdgeRemovals: Debouncer<[], void>;

	constructor(plugin: EnhancedCanvas) {
		this.plugin = plugin;
		this.flushEdgeUpdates = debounce(() => {
			void this.runFlushEdgeUpdates();
		}, EDGE_SYNC_DEBOUNCE_MS, true);
		this.flushEdgeRemovals = debounce(() => {
			void this.runFlushEdgeRemovals();
		}, EDGE_SYNC_DEBOUNCE_MS, true);
	}

	register(): void {
		this.unloaded = false;
		// Capture and clear synchronously on load so a rapid unload cannot lose
		// the prior instance's handoff promise before onLayoutReady fires.
		this.pendingCleanup = window.enhancedCanvasCleanup;
		delete window.enhancedCanvasCleanup;

		this.plugin.register(() => {
			this.dispose();
		});

		this.registerCanvasAutoLink();
		this.registerFileManagerPatches();

		this.plugin.app.workspace.onLayoutReady(() => {
			void this.runInitialSync();
		});
	}

	private dispose(): void {
		this.unloaded = true;
		this.flushEdgeUpdates.cancel();
		this.flushEdgeRemovals.cancel();
		this.pendingEdgeUpdates.clear();
		this.pendingEdgeRemovals.clear();
	}

	onUnload(): Promise<string[]> {
		this.dispose();
		return this.cleanupCanvasProperties();
	}

	private async editFrontmatter(
		file: TFile,
		fn: (frontmatter: Record<string, unknown>) => void,
	): Promise<void> {
		await this.plugin.app.fileManager.processFrontMatter(file, (raw: unknown) => {
			if (!isRecord(raw)) return;
			fn(raw);
		});
	}

	private async runInitialSync(): Promise<void> {
		if (this.unloaded) return;

		try {
			// A reload unloads the old instance first; its cleanup is still
			// stripping notes. Wait for it, or the sync below trusts the stale
			// cache, skips those notes and they lose their keys.
			const pendingCleanup = this.pendingCleanup;
			this.pendingCleanup = undefined;
			if (pendingCleanup) await pendingCleanup;
			if (this.unloaded) return;
			await this.syncAllCanvasProperties(Boolean(pendingCleanup));
		} catch (error) {
			console.error("Enhanced Canvas: Error in metadata update loop", error);
		}
	}

	/**
	 * Add 'canvas' and canvas basename properties to the node frontmatter.
	 */
	addProperty(node: JsonNodeRef, canvasFile: TFile): void {
		if (!this.plugin.settings.enableFrontmatter) return;
		if (!node.file) return;
		const file = this.plugin.app.vault.getFileByPath(node.file); // node is JSON node, not canvas node
		if (!file) return;

		const basename = canvasFile.basename;
		const hasCanvasLink = (links: string[]) => links.some(link => canvasLinkBasename(link) === basename);

		// Skip the write when the cached frontmatter already carries both properties.
		const cached = getFrontmatterRecord(this.plugin.app.metadataCache, file);
		if (cached && cached[basename] && hasCanvasLink(frontmatterValueToArray(cached.canvas))) return;

		void this.editFrontmatter(file, (frontmatter) => {
			writeLinkSet(frontmatter, 'canvas', (links) =>
				hasCanvasLink(links) ? links : [...links, `[[${canvasFile.name}]]`]);

			if (!frontmatter[basename]) {
				frontmatter[basename] = [];
			}

			ensureCanvasKeyOrder(frontmatter, [basename]);
		});
	}

	/**
	 * For JSON nodes only, which are stored in the canvas file, not the canvas node in Obsidian.
	 */
	async removeProperty(node: JsonNodeRef, canvasFile: TFile): Promise<void> {
		if (!this.plugin.settings.enableFrontmatter) return;
		if (!node.file) return;
		const file = this.plugin.app.vault.getFileByPath(node.file); // node is JSON node, not canvas node
		if (!file) return;

		const basename = canvasFile.basename;
		const isCanvasLink = (link: string) => canvasLinkBasename(link) === basename;

		// Skip the write when the cached frontmatter has nothing to remove.
		const cached = getFrontmatterRecord(this.plugin.app.metadataCache, file);
		if (!cached || (!Object.prototype.hasOwnProperty.call(cached, basename) && !frontmatterValueToArray(cached.canvas).some(isCanvasLink))) return;

		await this.editFrontmatter(file, (frontmatter) => {
			delete frontmatter[basename];
			writeLinkSet(frontmatter, 'canvas', (links) => links.filter(link => !isCanvasLink(link)));
		});
	}

	/**
	 * For JSON nodes only, which are stored in the canvas file, not the canvas node in Obsidian.
	 */
	renameProperty(node: JsonNodeRef, oldName: string, newName: string): void {
		if (!this.plugin.settings.enableFrontmatter) return;
		if (!node.file) return;
		const file = this.plugin.app.vault.getFileByPath(node.file);
		if (!file) return;

		const getBaseName = (name: string) => name.substring(name.lastIndexOf('/') + 1);

		const nextFileName = getBaseName(newName);
		const oldBaseName = stripCanvasExtension(oldName);
		const newBaseName = stripCanvasExtension(nextFileName);
		// Folder moves keep the basename; the cache only gates whether to write.
		if (oldBaseName === newBaseName) return;
		const cached = getFrontmatterRecord(this.plugin.app.metadataCache, file);
		if (!cached || !Object.prototype.hasOwnProperty.call(cached, oldBaseName)) return;

		void this.editFrontmatter(file, (frontmatter) => {
			// rebuild the frontmatter with the new property name
			const newFrontmatter = Object.fromEntries(
				Object.entries(frontmatter).map(([key, value]) => [
					key === oldBaseName ? newBaseName : key,
					value,
				])
			);

			// remove all properties and assign the new frontmatter
			Object.keys(frontmatter).forEach(key => {
				delete frontmatter[key];
			});
			Object.assign(frontmatter, newFrontmatter);
			ensureCanvasKeyOrder(frontmatter, [newBaseName]);
		});
	}

	async removeAllProperty(canvas: Canvas, canvasData: CanvasData): Promise<void> {
		if (!this.plugin.settings.enableFrontmatter) return;
		const canvasFile = canvas?.view?.file;
		if (!canvasFile) return;

		const nodes = Array.isArray(canvasData?.nodes) ? canvasData.nodes : [];
		await Promise.all(nodes.map(async (node) => {
			if (node.type !== 'file' || !node.file) return;
			await this.removeProperty(node, canvasFile);
		}));
	}

	/**
	 * Startup sweep: ensures every markdown note referenced by a canvas carries
	 * the plugin's frontmatter properties (the `canvas` link list plus one
	 * property per canvas holding links to edge-connected notes).
	 *
	 * The desired state is aggregated across all canvases first, then compared
	 * against the metadata cache, so each note gets at most one
	 * `processFrontMatter` write — and none at all when it is already up to
	 * date, which is the common case on restart. `ignoreCache` skips that
	 * check: right after the unload cleanup the cache still shows the keys it
	 * just removed.
	 */
	async syncAllCanvasProperties(ignoreCache = false): Promise<void> {
		if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

		interface DesiredProps {
			/** Per-canvas properties (canvas basenames) that must exist, one per
			 * entry the `canvas` property must carry. */
			ensureKeys: Set<string>;
			/** Links each per-canvas property must contain. */
			linksByKey: Map<string, Set<string>>;
		}
		const desiredByPath = new Map<string, DesiredProps>();
		const getDesired = (path: string): DesiredProps => {
			let desired = desiredByPath.get(path);
			if (!desired) {
				desired = { ensureKeys: new Set(), linksByKey: new Map() };
				desiredByPath.set(path, desired);
			}
			return desired;
		};

		const canvasFiles = this.plugin.app.vault.getFiles().filter(file => file.extension === 'canvas');

		await Promise.all(canvasFiles.map(async (canvasFile) => {
			if (this.unloaded) return;
			let rawCanvas: unknown;
			try {
				const content = await this.plugin.app.vault.cachedRead(canvasFile);
				if (!content || content.trim() === '') return;
				rawCanvas = parseJsonUnknown(content);
			} catch (error) {
				console.error("Enhanced Canvas: Failed to read canvas file", canvasFile.path, error);
				return;
			}
			if (!isRecord(rawCanvas)) return;

			const rawNodes = Array.isArray(rawCanvas.nodes) ? rawCanvas.nodes : [];
			const rawEdges = Array.isArray(rawCanvas.edges) ? rawCanvas.edges : [];

			const nodeById = new Map<string, { id: string; file?: string }>();
			for (const item of rawNodes) {
				if (!isRecord(item) || typeof item.id !== 'string') continue;
				const filePath = typeof item.file === 'string' && item.file !== '' ? item.file : undefined;
				nodeById.set(item.id, { id: item.id, file: filePath });
				if (filePath) {
					getDesired(filePath).ensureKeys.add(canvasFile.basename);
				}
			}

			for (const item of rawEdges) {
				if (!isRecord(item) || typeof item.fromNode !== 'string' || typeof item.toNode !== 'string') continue;
				const fromNode = nodeById.get(item.fromNode);
				const toNode = nodeById.get(item.toNode);

				if (!fromNode?.file || !toNode?.file) continue;
				if (fromNode.file === toNode.file) continue;

				const toFile = this.plugin.app.vault.getFileByPath(toNode.file);
				if (!toFile) continue;

				const link = generateNonEmbedLink(this.plugin.app, toFile, fromNode.file);

				const desired = getDesired(fromNode.file);
				let links = desired.linksByKey.get(canvasFile.basename);
				if (!links) {
					links = new Set();
					desired.linksByKey.set(canvasFile.basename, links);
				}
				links.add(link);
			}
		}));

		await Promise.all(Array.from(desiredByPath.entries()).map(async ([path, desired]) => {
			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

			const file = this.plugin.app.vault.getFileByPath(path);
			// processFrontMatter only works on markdown notes; skip everything else.
			if (!file || file.extension !== 'md') return;

			const cached = getFrontmatterRecord(this.plugin.app.metadataCache, file);
			if (cached && !ignoreCache) {
				const cachedCanvas = frontmatterValueToArray(cached.canvas);
				const cachedKeys = Object.keys(cached);
				const canvasKeyIndex = cachedKeys.indexOf('canvas');
				const upToDate =
					Array.from(desired.ensureKeys).every(key =>
						cachedCanvas.some(link => canvasLinkBasename(link) === key) &&
						// The key must exist *and* sit below the `canvas` property in the YAML.
						Boolean(cached[key]) && canvasKeyIndex !== -1 && canvasKeyIndex < cachedKeys.indexOf(key)) &&
					Array.from(desired.linksByKey.entries()).every(([key, links]) => {
						const existing = frontmatterValueToArray(cached[key]);
						return Array.from(links).every(link => existing.includes(link));
					});
				if (upToDate) return;
			}

			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

			try {
				await this.editFrontmatter(file, (frontmatter) => {
					writeLinkSet(frontmatter, 'canvas', (links) => {
						for (const key of desired.ensureKeys) {
							if (!links.some(link => canvasLinkBasename(link) === key)) {
								links.push(`[[${key}.canvas]]`);
							}
						}
						return links;
					});

					for (const key of desired.ensureKeys) {
						if (!frontmatter[key]) {
							frontmatter[key] = [];
						}
					}

					for (const [key, links] of desired.linksByKey) {
						writeLinkSet(frontmatter, key, (merged) => {
							for (const link of links) {
								if (!merged.includes(link)) {
									merged.push(link);
								}
							}
							return merged;
						});
					}

					ensureCanvasKeyOrder(frontmatter, desired.ensureKeys);
				});
			} catch (error) {
				console.error("Enhanced Canvas: Failed to update properties for note", path, error);
			}
		}));
	}

	/**
	 * Strips every plugin-managed property from every markdown note: the
	 * `canvas` property plus each per-canvas property (named after a canvas
	 * basename). Note-driven rather than canvas-driven so it also removes
	 * orphans left behind by deleted/renamed canvases or removed nodes, and
	 * it works regardless of `enableFrontmatter`. Returns the paths of notes
	 * whose frontmatter could not be updated.
	 */
	async cleanupCanvasProperties(): Promise<string[]> {
		const canvasBasenames = new Set(
			this.plugin.app.vault.getFiles()
				.filter(file => file.extension === 'canvas')
				.map(file => file.basename)
		);

		const failedFiles: string[] = [];

		await Promise.all(this.plugin.app.vault.getMarkdownFiles().map(async (file) => {
			const cached = getFrontmatterRecord(this.plugin.app.metadataCache, file);
			if (!cached) return;
			if (!('canvas' in cached) && !Object.keys(cached).some(key => canvasBasenames.has(key))) return;

			try {
				await this.editFrontmatter(file, (frontmatter) => {
					for (const link of frontmatterValueToArray(frontmatter.canvas)) {
						delete frontmatter[canvasLinkBasename(link)];
					}
					delete frontmatter.canvas;

					for (const key of Object.keys(frontmatter)) {
						if (canvasBasenames.has(key)) delete frontmatter[key];
					}
				});
			} catch (error) {
				console.error("Enhanced Canvas: Failed to clean properties from note", file.path, error);
				failedFiles.push(file.path);
			}
		}));

		return failedFiles;
	}

	private async runFlushEdgeUpdates(): Promise<void> {
		if (this.unloaded || !this.plugin.settings.enableFrontmatter) {
			this.pendingEdgeUpdates.clear();
			return;
		}

		const pending = Array.from(this.pendingEdgeUpdates);
		this.pendingEdgeUpdates.clear();
		if (pending.length === 0) return;

		const edgesByCanvas = new Map<Canvas, CanvasEdge[]>();
		for (const edge of pending) {
			const canvas = edge?.canvas;
			if (!canvas?.view?.file) continue;
			let list = edgesByCanvas.get(canvas);
			if (!list) {
				list = [];
				edgesByCanvas.set(canvas, list);
			}
			list.push(edge);
		}

		for (const [canvas, canvasEdges] of edgesByCanvas) {
			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

			const canvasFile = canvas.view?.file;
			if (!canvasFile) continue;
			const canvasName = canvasFile.basename;

			const data = canvas.getData();
			const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
			const edges = Array.isArray(data?.edges) ? data.edges : [];

			const nodeById = new Map<string, AllCanvasNodeData>();
			const nodeIdsByFilePath = new Map<string, Set<string>>();
			for (const node of nodes) {
				nodeById.set(node.id, node);
				if (node.type === 'file' && typeof node.file === 'string' && node.file) {
					let ids = nodeIdsByFilePath.get(node.file);
					if (!ids) {
						ids = new Set();
						nodeIdsByFilePath.set(node.file, ids);
					}
					ids.add(node.id);
				}
			}

			const outgoingFilesBySourcePath = new Map<string, Set<string>>();
			for (const edgeData of edges) {
				const src = nodeById.get(edgeData.fromNode);
				const dst = nodeById.get(edgeData.toNode);
				if (
					src?.type === 'file' && typeof src.file === 'string' && src.file &&
					dst?.type === 'file' && typeof dst.file === 'string' && dst.file
				) {
					let targets = outgoingFilesBySourcePath.get(src.file);
					if (!targets) {
						targets = new Set();
						outgoingFilesBySourcePath.set(src.file, targets);
					}
					targets.add(dst.file);
				}
			}

			const edgesByFromPath = new Map<string, CanvasEdge[]>();
			for (const edge of canvasEdges) {
				const fromNode = edge?.from?.node;
				const toNode = edge?.to?.node;
				if (!fromNode || !toNode || !fromNode.filePath) continue;
				// Node gone from the canvas (closed or node deleted) — removeNodeUpdate
				// owns that cleanup; reconciling against the now-empty data would
				// wrongly strip every link.
				if (!nodeIdsByFilePath.get(fromNode.filePath)?.has(fromNode.id)) continue;

				let group = edgesByFromPath.get(fromNode.filePath);
				if (!group) {
					group = [];
					edgesByFromPath.set(fromNode.filePath, group);
				}
				group.push(edge);
			}

			for (const [fromFilePath, groupEdges] of edgesByFromPath) {
				if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

				const fromFile = this.plugin.app.vault.getFileByPath(fromFilePath);
				if (!fromFile) continue;

				const outgoingSet = outgoingFilesBySourcePath.get(fromFilePath) ?? new Set<string>();
				const resolvedLinks = this.plugin.app.metadataCache.resolvedLinks[fromFilePath] ?? {};
				const linksToRemove: string[] = [];
				for (const filePath of Object.keys(resolvedLinks)) {
					if (outgoingSet.has(filePath)) continue;
					if (filePath === canvasFile.path) continue;
					const targetFile = this.plugin.app.vault.getFileByPath(filePath);
					if (!targetFile) continue;
					linksToRemove.push(generateNonEmbedLink(this.plugin.app, targetFile, fromFile.path));
				}

				// Only add links when the edge is still present in the canvas data —
				// the debounced sync may run after the edge was already deleted again.
				const linksToAddSet = new Set<string>();
				for (const edge of groupEdges) {
					const toPath = edge.to?.node?.filePath;
					if (!toPath || toPath === fromFilePath || !outgoingSet.has(toPath)) continue;
					const targetFile = this.plugin.app.vault.getFileByPath(toPath);
					if (!targetFile) continue;
					linksToAddSet.add(generateNonEmbedLink(this.plugin.app, targetFile, fromFile.path));
				}
				const linksToAdd = Array.from(linksToAddSet);

				// Early skip via the metadata cache so a clean canvas open issues no
				// writes. The cache lags right after a write, so it only gates the
				// call — the actual add/remove decisions are made against the real
				// frontmatter inside editFrontmatter below.
				const cachedFrontmatter = getFrontmatterRecord(this.plugin.app.metadataCache, fromFile);
				const cachedLinks = frontmatterValueToArray(cachedFrontmatter?.[canvasName]);
				const cacheOutOfDate =
					linksToRemove.some(link => cachedLinks.includes(link)) ||
					linksToAdd.some(link => !cachedLinks.includes(link));
				if (!cacheOutOfDate) continue;

				const removeSet = new Set(linksToRemove);
				try {
					await this.editFrontmatter(fromFile, (fm) => {
						writeLinkSet(fm, canvasName, (links) => {
							const next = links.filter(link => !removeSet.has(link));
							for (const link of linksToAdd) {
								if (!next.includes(link)) next.push(link);
							}
							return next;
						});

						ensureCanvasKeyOrder(fm, [canvasName]);
					});
				} catch (error) {
					console.error("Enhanced Canvas: Failed to update frontmatter for edge sync", fromFilePath, error);
				}
			}
		}
	}

	private queueEdgeRemoval(canvas: Canvas, edge: CanvasEdge): void {
		if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;
		const targetCanvas = edge?.canvas ?? canvas;
		const fromFilePath = edge?.from?.node?.filePath;
		const toFilePath = edge?.to?.node?.filePath;
		const canvasFile = targetCanvas?.view?.file;
		if (!targetCanvas || !fromFilePath || !toFilePath || !canvasFile) return;

		let entry = this.pendingEdgeRemovals.get(canvasFile);
		if (!entry) {
			entry = { canvas: targetCanvas, byFrom: new Map() };
			this.pendingEdgeRemovals.set(canvasFile, entry);
		} else {
			// The tab may have been reopened (new Canvas instance) since the first enqueue: keep the latest live one.
			entry.canvas = targetCanvas;
		}
		const { byFrom } = entry;
		let toSet = byFrom.get(fromFilePath);
		if (!toSet) {
			toSet = new Set();
			byFrom.set(fromFilePath, toSet);
		}
		toSet.add(toFilePath);
		this.flushEdgeRemovals();
	}

	private async runFlushEdgeRemovals(): Promise<void> {
		if (this.unloaded || !this.plugin.settings.enableFrontmatter) {
			this.pendingEdgeRemovals.clear();
			return;
		}

		const pending = Array.from(this.pendingEdgeRemovals.entries());
		this.pendingEdgeRemovals.clear();
		if (pending.length === 0) return;

		for (const [canvasFile, { canvas, byFrom: removalsByFromPath }] of pending) {
			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

			// Deleted since enqueue: the trash handler owns its properties.
			if (isDeletedFile(canvasFile) || this.plugin.app.vault.getFileByPath(canvasFile.path) !== canvasFile) continue;
			let data: unknown;
			if (canvas.view?.file === canvasFile) {
				data = canvas.getData();
			} else {
				// Tab closed/switched since enqueue: unloading the view saved it, so the file is current.
				// A stale read still lists the edge → link kept; never strips a valid one.
				try {
					data = parseJsonUnknown(await this.plugin.app.vault.read(canvasFile));
				} catch (error) {
					// Unreadable or mid-write: keep the links (never strip a valid one) and go on with the other canvases.
					console.error("Enhanced Canvas: Failed to read canvas for edge removal", canvasFile.path, error);
					continue;
				}
				if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;
			}
			// Read after the await: a rename since enqueue (or during the read) changed it, and the key must match.
			const canvasName = canvasFile.basename;
			const nodes = isRecord(data) && Array.isArray(data.nodes) ? (data.nodes as unknown[]) : [];
			const edges = isRecord(data) && Array.isArray(data.edges) ? (data.edges as unknown[]) : [];

			const nodeById = new Map<unknown, Record<string, unknown>>();
			for (const node of nodes) {
				if (isRecord(node)) nodeById.set(node.id, node);
			}

			const outgoingFilesBySourcePath = new Map<string, Set<string>>();
			for (const edgeData of edges) {
				if (!isRecord(edgeData)) continue;
				const src = nodeById.get(edgeData.fromNode);
				const dst = nodeById.get(edgeData.toNode);
				if (
					src?.type === 'file' && typeof src.file === 'string' && src.file &&
					dst?.type === 'file' && typeof dst.file === 'string' && dst.file
				) {
					let targets = outgoingFilesBySourcePath.get(src.file);
					if (!targets) {
						targets = new Set();
						outgoingFilesBySourcePath.set(src.file, targets);
					}
					targets.add(dst.file);
				}
			}

			for (const [fromFilePath, toFilePaths] of removalsByFromPath) {
				if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

				const fromFile = this.plugin.app.vault.getFileByPath(fromFilePath);
				if (!fromFile) continue;

				const stillConnected = outgoingFilesBySourcePath.get(fromFilePath);
				const linksToRemove: string[] = [];
				for (const toFilePath of toFilePaths) {
					if (stillConnected?.has(toFilePath)) continue;
					const toFile = this.plugin.app.vault.getFileByPath(toFilePath);
					if (!toFile) continue;
					linksToRemove.push(generateNonEmbedLink(this.plugin.app, toFile, fromFilePath));
				}

				if (linksToRemove.length === 0) continue;

				const removeSet = new Set(linksToRemove);
				try {
					await this.editFrontmatter(fromFile, (fm) => {
						writeLinkSet(fm, canvasName, (links) => links.filter(link => !removeSet.has(link)));
						ensureCanvasKeyOrder(fm, [canvasName]);
					});
				} catch (error) {
					console.error("Enhanced Canvas: Failed to remove frontmatter edge link", fromFilePath, error);
				}
			}
		}
	}

	/**
	 * Registers patches for the application's FileManager to intercept file deletion
	 * and rename operations. This function ensures data integrity by automatically
	 * cleaning up references to the modified files throughout the vault before the
	 * original operation proceeds.
	 */
	private registerFileManagerPatches(): void {
		// Obsidian calls trashFile for folders too, and only once per folder — never
		// per contained note. Expand to the files that deletion actually removes.
		const filesIn = (file: TAbstractFile): TFile[] => {
			if (file instanceof TFile) return [file];
			const files: TFile[] = [];
			if (file instanceof TFolder) {
				Vault.recurseChildren(file, (child) => {
					if (child instanceof TFile) files.push(child);
				});
			}
			return files;
		};

		const deleteFile = async (file: TFile) => {
			if (!this.plugin.settings.enableFrontmatter) return;
			if (isDeletedFile(file)) return;

			const backLinks = this.plugin.app.metadataCache.getBacklinksForFile(file);
			if (!backLinks || !backLinks.data) return;

			// Resolve links like Obsidian does, so `[[folder/Name]]` matches and a
			// same-basename file in another folder does not.
			const linksToFile = (text: string, sourcePath: string) =>
				Array.from(text.matchAll(/\[\[([^\]|#]+)/g)).some((m) => {
					const rawLink = m[1];
					if (!rawLink) return false;
					return this.plugin.app.metadataCache.getFirstLinkpathDest(rawLink.trim(), sourcePath) === file;
				});

			for (const [sourcePath] of backLinks.data.entries()) {
				const sourceFile = this.plugin.app.vault.getFileByPath(sourcePath);
				if (!sourceFile || sourceFile.extension !== 'md') continue;
				// Gate on the raw frontmatter block (the cache omits `![[x]]` embeds); avoids a YAML rewrite.
				const fm = (await this.plugin.app.vault.cachedRead(sourceFile)).match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
				if (!fm || !linksToFile(fm, sourcePath)) continue;

				await this.editFrontmatter(sourceFile, (frontmatter) => {
					// Only the plugin's per-canvas keys; user list properties are not ours to edit.
					const canvasKeys = new Set(frontmatterValueToArray(frontmatter.canvas).map(canvasLinkBasename));
					canvasKeys.forEach(key => {
						if (!frontmatterValueToArray(frontmatter[key]).some(link => linksToFile(link, sourcePath))) return;
						writeLinkSet(frontmatter, key, (links) => links.filter(link => !linksToFile(link, sourcePath)));
					});
				});
			}
		};

		const deleteCanvasFile = async (file: TFile) => {
			if (!this.plugin.settings.enableFrontmatter) return;
			if (file.extension !== 'canvas') return;
			if (isDeletedFile(file)) return;

			const content = await this.plugin.app.vault.cachedRead(file);
			if (!content) return;
			const parsed = parseJsonUnknown(content);
			if (!isRecord(parsed) || !Array.isArray(parsed.nodes)) return;

			for (const node of parsed.nodes) {
				if (!isRecord(node) || node.type !== 'file' || typeof node.file !== 'string') continue;
				void this.removeProperty({ file: node.file }, file);
			}
		};

		const renameCanvasFile = async (file: TFile, newPath: string) => {
			if (!this.plugin.settings.enableFrontmatter) return;
			if (file.extension !== 'canvas') return;
			if (isDeletedFile(file)) return;

			const content = await this.plugin.app.vault.cachedRead(file);
			if (!content) return;
			const parsed = parseJsonUnknown(content);
			if (!isRecord(parsed) || !Array.isArray(parsed.nodes)) return;

			for (const node of parsed.nodes) {
				if (!isRecord(node) || node.type !== 'file' || typeof node.file !== 'string') continue;
				this.renameProperty({ file: node.file }, file.name, newPath);
			}
		};

		const proto = Reflect.getPrototypeOf(this.plugin.app.fileManager);
		if (!isRecord(proto)) return;

		const factories: Partial<{
			[K in keyof FileManagerPatchTarget]: (next: FileManagerPatchTarget[K]) => FileManagerPatchTarget[K];
		}> = {};

		if (typeof proto.trashFile === 'function') {
			factories.trashFile = (old: TrashFileFn) => {
				// Cleanup reads the files being removed, so it has to finish before
				// the vault removes them. Failures must never block the deletion.
				return async function (this: FileManager, file: TAbstractFile) {
					for (const child of filesIn(file)) {
						try {
							await deleteCanvasFile(child);
							await deleteFile(child);
						} catch (error) {
							console.error("Enhanced Canvas: cleanup before trash failed", child.path, error);
						}
					}
					return Reflect.apply(old, this, [file]);
				};
			};
		}

		if (typeof proto.renameFile === 'function') {
			factories.renameFile = (old: RenameFileFn) => {
				return async function (this: FileManager, file: TAbstractFile, newPath: string) {
					if (file instanceof TFile) {
						try {
							await renameCanvasFile(file, newPath);
						} catch (error) {
							console.error("Enhanced Canvas: cleanup before rename failed", file.path, error);
						}
					}
					return Reflect.apply(old, this, [file, newPath]);
				};
			};
		}

		if (Object.keys(factories).length === 0) return;
		this.plugin.register(around(proto as FileManagerPatchTarget, factories));
	}

	/**
	 * Establishes real-time synchronization to manage frontmatter properties
	 * in source files based on their connections within a canvas.
	 * This ensures file metadata automatically reflects the
	 * visual graph structure as nodes and edges are added, removed, or updated.
	 */
	private registerCanvasAutoLink(): void {
		// edge.update() fires on every geometric change (node drag, pan, layout),
		// but the frontmatter sync only depends on what the edge connects. Track
		// each edge's endpoints and queue a sync only when they change. The first
		// sighting is the baseline: new edges are already synced by the addEdge
		// patch below.
		const edgeConnectivity = new WeakMap<CanvasEdge, string>();
		const updateTargetNode = (e: CanvasEdge) => {
			const connectivity =
				`${e.from?.node?.id ?? ''}:${e.from?.node?.filePath ?? ''}` +
				`->${e.to?.node?.id ?? ''}:${e.to?.node?.filePath ?? ''}`;
			const previous = edgeConnectivity.get(e);
			if (previous === connectivity) return;
			edgeConnectivity.set(e, connectivity);
			if (previous === undefined) return;
			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;

			this.pendingEdgeUpdates.add(e);
			this.flushEdgeUpdates();
		};

		// remove the node frontmatter when the node is removed
		const removeNodeUpdate = (node: CanvasNode) => {
			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;
			if (node?.file?.extension !== 'md') return;

			const canvasFile = node?.canvas?.view?.file;
			if (!canvasFile || !canvasFile.name) return;

			if (node.filePath) {
				// Check if other nodes in the canvas are using the same source file
				const canvasData = node.canvas.getData();
				const nodes = Array.isArray(canvasData?.nodes) ? canvasData.nodes : [];
				const otherNodes = nodes.filter(
					(n) => n.type === 'file' && n.file === node.filePath
				);

				// Only remove the property if no other nodes are using the same source file
				if (otherNodes.length === 0) {
					const tmpNode: JsonNodeRef = { file: node.filePath };
					void this.removeProperty(tmpNode, canvasFile);
				}
			}
		};

		// aims to add the canvas file link to the property named after the canvas file name.
		const addNodeUpdate = (node: CanvasNode) => {
			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;
			if (node?.file?.extension !== 'md') return;

			const canvasFile = node?.canvas?.view?.file;
			if (!canvasFile || !canvasFile.name) return;

			if (node.filePath) {
				const tmpNode: JsonNodeRef = { file: node.filePath };
				this.addProperty(tmpNode, canvasFile);
			}
		};

		const patchedEdgePrototypes = new WeakSet<object>();

		const selfPatched = (edge: CanvasEdge) => {
			const proto = Reflect.getPrototypeOf(edge);
			if (!proto || patchedEdgePrototypes.has(proto) || !isRecord(proto) || typeof proto.update !== 'function') return;
			patchedEdgePrototypes.add(proto);

			type EdgeUpdateTarget = { update: EdgeUpdateFn };
			const uninstaller = around(proto as EdgeUpdateTarget, {
				update: (next: EdgeUpdateFn) => {
					return function (this: CanvasEdge, ...args: unknown[]) {
						const result = Reflect.apply(next, this, args);
						updateTargetNode(this);
						return result;
					};
				},
			});

			this.plugin.register(uninstaller);
		};

		let canvasPatched = false;

		const patchCanvas = (): boolean => {
			if (canvasPatched) return false;

			const canvas = getAnyCanvas(this.plugin.app);
			if (!canvas) return false;
			const proto = Reflect.getPrototypeOf(canvas);
			if (!isRecord(proto)) return false;

			const factories: Partial<{
				[K in keyof CanvasPatchTarget]: (next: CanvasPatchTarget[K]) => CanvasPatchTarget[K];
			}> = {};

			if (typeof proto.removeNode === 'function') {
				factories.removeNode = (old: CanvasNodeMutator) => {
					return function (this: Canvas, node: CanvasNode) {
						const result = Reflect.apply(old, this, [node]);
						if (this.isClearing !== true) {
							removeNodeUpdate(node);
						}
						return result;
					};
				};
			}

			if (typeof proto.addNode === 'function') {
				factories.addNode = (old: CanvasNodeMutator) => {
					return function (this: Canvas, node: CanvasNode) {
						const result = Reflect.apply(old, this, [node]);
						addNodeUpdate(node);
						return result;
					};
				};
			}

			if (typeof proto.removeEdge === 'function') {
				factories.removeEdge = (old: CanvasEdgeMutator) => {
					return function (this: Canvas, edge: CanvasEdge) {
						const result = Reflect.apply(old, this, [edge]);
						if (this.isClearing !== true) {
							queueRemoval(this, edge);
						}
						return result;
					};
				};
			}

			if (typeof proto.addEdge === 'function') {
				factories.addEdge = (old: CanvasEdgeMutator) => {
					return function (this: Canvas, edge: CanvasEdge) {
						const result = Reflect.apply(old, this, [edge]);
						selfPatched(edge);
						queueUpdate(edge);
						return result;
					};
				};
			}

			if (typeof proto.clear === 'function') {
				factories.clear = (old: CanvasClearFn) => {
					return function (this: Canvas) {
						this.isClearing = true;
						try {
							return Reflect.apply(old, this, []);
						} finally {
							this.isClearing = false;
						}
					};
				};
			}

			if (Object.keys(factories).length === 0) return false;

			const uninstaller = around(proto as CanvasPatchTarget, factories);
			this.plugin.register(uninstaller);
			canvasPatched = true;
			return true;
		};

		const queueRemoval = (canvas: Canvas, edge: CanvasEdge) => {
			this.queueEdgeRemoval(canvas, edge);
		};

		const queueUpdate = (edge: CanvasEdge) => {
			if (this.unloaded || !this.plugin.settings.enableFrontmatter) return;
			this.pendingEdgeUpdates.add(edge);
			this.flushEdgeUpdates();
		};

		this.plugin.registerLazyPatcher(patchCanvas);
	}
}

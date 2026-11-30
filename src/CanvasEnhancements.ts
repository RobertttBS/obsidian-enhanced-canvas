import { App, FileView, ItemView } from 'obsidian';
import { around } from 'monkey-around';
import { Canvas, CanvasNode } from '../Canvas';
import type EnhancedCanvas from '../main';
import {
	createMockEvent,
	isCanvasView,
	isRecord,
	selectCanvasNodes,
} from './CanvasUtils';
import { EnhancedCanvasSettings } from './settings';

const FOCUS_CLICK_TTL_MS = 500;
const FOCUS_ZOOM_DELAY_MS = 100;
const STACKED_TAB_SETTLE_MS = 200;
const AUTO_HEIGHT_RESET_MS = 300;
const AUTO_HEIGHT_BLUR_DELAY_MS = 300;

type ResizeMethodFn = (this: CanvasNode, event: unknown, direction: string, ...rest: unknown[]) => unknown;
type BlurMethodFn = (this: CanvasNode, ...args: unknown[]) => unknown;
type AutoHeightProto = {
	onResizeDblclick: ResizeMethodFn;
	onResizePointerdown: ResizeMethodFn;
	blur: BlurMethodFn;
};

function asElement(target: EventTarget | null, view: Window | null): Element | null {
	if (!target) return null;
	const viewObj: unknown = view;
	const ctor: unknown = isRecord(viewObj) ? viewObj.Element : undefined;
	if (typeof ctor === 'function') {
		return target instanceof ctor ? (target as Element) : null;
	}
	return target instanceof Element ? target : null;
}

/**
 * Registers event listeners to implement a "zoom to node" feature.
 *
 * Automatically focuses the canvas on the relevant node when a user navigates
 * to the canvas by clicking a link from another file's metadata/properties
 * panel or search results.
 */
export function registerFocusCanvas(plugin: EnhancedCanvas): void {
	let isMetadataClicked = false;
	let clickedSourceFile: string | null = null;
	let clickResetTimer: number | null = null;
	let zoomTimer: number | null = null;
	let zoomWin: Window = window;
	let unloaded = false;

	plugin.register(() => {
		unloaded = true;
		if (clickResetTimer !== null) {
			window.clearTimeout(clickResetTimer);
			clickResetTimer = null;
		}
		if (zoomTimer !== null) {
			zoomWin.clearTimeout(zoomTimer);
			zoomTimer = null;
		}
		isMetadataClicked = false;
		clickedSourceFile = null;
	});

	const handleClick = (evt: MouseEvent) => {
		if (unloaded) return;
		const target = asElement(evt.target, evt.view);
		if (!target) return;

		if (target.closest('.metadata-container') || target.closest('.search-result-container')) {
			isMetadataClicked = true;

			const activeView = plugin.app.workspace.getActiveViewOfType(FileView);
			clickedSourceFile = activeView?.file?.path ?? null;

			if (clickResetTimer !== null) window.clearTimeout(clickResetTimer);
			clickResetTimer = window.setTimeout(() => {
				clickResetTimer = null;
				isMetadataClicked = false;
				clickedSourceFile = null;
			}, FOCUS_CLICK_TTL_MS);
		}
	};

	// DOM events don't cross window boundaries, so attach to every window's
	// document — main, any popouts open at load, and any opened later.
	const attachedDocs = new WeakSet<Document>();
	const attachTo = (doc: Document) => {
		if (attachedDocs.has(doc)) return;
		attachedDocs.add(doc);
		plugin.registerDomEvent(doc, 'click', handleClick, true);
	};

	attachTo(plugin.app.workspace.containerEl.ownerDocument); // the main window's

	plugin.app.workspace.iterateAllLeaves((leaf) => {
		const doc = leaf.view.containerEl.ownerDocument;
		if (doc) attachTo(doc);
	});

	plugin.registerEvent(
		plugin.app.workspace.on('window-open', (_workspaceWindow, win: Window) => {
			attachTo(win.document);
		})
	);

	plugin.registerEvent(
		plugin.app.workspace.on('active-leaf-change', () => {
			void Promise.resolve().then(() => {
				if (unloaded || !isMetadataClicked || !clickedSourceFile) return;

				const activeLeaf = plugin.app.workspace.getActiveViewOfType(ItemView);
				if (!isCanvasView(activeLeaf)) return;

				const prevFile = clickedSourceFile;
				if (!prevFile) return;

				const matchingNodes = Array.from(activeLeaf.canvas.nodes.values()).filter(
					(node) => node?.filePath === prevFile
				);
				selectCanvasNodes(activeLeaf.canvas, matchingNodes);

				if (zoomTimer !== null) {
					zoomWin.clearTimeout(zoomTimer);
					zoomTimer = null;
				}
				zoomWin = activeLeaf.containerEl.win ?? window;
				zoomTimer = zoomWin.setTimeout(() => {
					zoomTimer = null;
					if (unloaded || !activeLeaf.containerEl.isConnected) return;
					activeLeaf.canvas.zoomToSelection();
				}, FOCUS_ZOOM_DELAY_MS);
			});
		})
	);
}

/**
 * Installs hooks into the native Canvas prototype to enable automatic height adjustment behavior,
 * allowing nodes to dynamically resize to fit their content in response to specific user gestures
 * on resize handles.
 */
export function registerCanvasNodeAutoHeightPatcher(plugin: EnhancedCanvas): void {
	let patched = false;
	let unloaded = false;
	const activeCleanups = new Set<() => void>();
	const nodeTimerCleanups = new WeakMap<CanvasNode, () => void>();

	plugin.register(() => {
		unloaded = true;
		for (const cleanup of Array.from(activeCleanups)) {
			cleanup();
		}
		activeCleanups.clear();
	});

	const scheduleTimeout = (win: Window, fn: () => void, ms: number): { id: number; cancel: () => void } => {
		const cancel = () => {
			win.clearTimeout(id);
			activeCleanups.delete(cancel);
		};
		const id = win.setTimeout(() => {
			activeCleanups.delete(cancel);
			if (!unloaded) fn();
		}, ms);
		activeCleanups.add(cancel);
		return { id, cancel };
	};

	const patch = (): boolean => {
		if (patched) return true;

		// Needs a file or text node: both extend the markdown-node class that owns the
		// real onResizeDblclick/blur. Link and group nodes sit on other branches, and
		// patching their parent would leave markdown nodes unpatched.
		let markdownNode: CanvasNode | undefined;
		for (const leaf of plugin.app.workspace.getLeavesOfType("canvas")) {
			if (!isCanvasView(leaf.view)) continue;
			const nodes = leaf.view.canvas.nodes;
			markdownNode = Array.from(nodes.values()).find((n) => n.filePath !== undefined || n.text !== undefined);
			if (markdownNode) break;
		}
		if (!markdownNode) return false;

		const nodeProto: unknown = Reflect.getPrototypeOf(markdownNode);
		const baseProto: unknown = isRecord(nodeProto) ? Reflect.getPrototypeOf(nodeProto) : null;
		if (!isRecord(baseProto)) return false;

		const methodsToPatch: Partial<{
			[K in keyof AutoHeightProto]: (next: AutoHeightProto[K]) => AutoHeightProto[K];
		}> = {};

		if (typeof baseProto.onResizeDblclick === 'function') {
			methodsToPatch.onResizeDblclick = (originalMethod: ResizeMethodFn) => {
				return function (this: CanvasNode, event: unknown, direction: string, ...rest: unknown[]) {
					if (direction === "bottom") {
						nodeTimerCleanups.get(this)?.();
						nodeTimerCleanups.delete(this);
						this._autoHeightTimer = null;
						this.autoHeightEnabled = true;
					}
					// Unclamped: maxAutoResizeHeight only applies to split (CanvasExploder).
					return Reflect.apply(originalMethod, this, [event, direction, ...rest]);
				};
			};
		}

		if (typeof baseProto.onResizePointerdown === 'function') {
			methodsToPatch.onResizePointerdown = (originalMethod: ResizeMethodFn) => {
				return function (this: CanvasNode, event: unknown, direction: string, ...rest: unknown[]) {
					const result = Reflect.apply(originalMethod, this, [event, direction, ...rest]);
					const win = this.nodeEl?.win ?? window;

					if (direction === "bottom") {
						nodeTimerCleanups.get(this)?.();
						const { id, cancel } = scheduleTimeout(win, () => {
							nodeTimerCleanups.delete(this);
							this.autoHeightEnabled = false;
							this._autoHeightTimer = null;
						}, AUTO_HEIGHT_RESET_MS);
						nodeTimerCleanups.set(this, cancel);
						this._autoHeightTimer = id;
					} else if ((direction === "right" || direction === "left") && this.autoHeightEnabled === true) {
						const cleanupPointerUp = () => {
							win.removeEventListener("pointerup", handlePointerUp);
							activeCleanups.delete(cleanupPointerUp);
						};
						const handlePointerUp = () => {
							activeCleanups.delete(cleanupPointerUp);
							scheduleTimeout(win, () => {
								if (!this.canvas?.nodes?.has(this.id)) return;
								if (this.nodeEl?.classList.contains('is-resizing')) return;
								if (typeof this.onResizeDblclick === 'function') {
									this.onResizeDblclick(event, "bottom");
								}
							}, 0);
						};

						activeCleanups.add(cleanupPointerUp);
						win.addEventListener("pointerup", handlePointerUp, { once: true });
					}

					return result;
				};
			};
		}

		if (typeof baseProto.blur === 'function') {
			methodsToPatch.blur = (originalMethod: BlurMethodFn) => {
				return function (this: CanvasNode, ...args: unknown[]) {
					const result = Reflect.apply(originalMethod, this, args);

					if (this.autoHeightEnabled) {
						const win = this.nodeEl?.win ?? window;
						scheduleTimeout(win, () => {
							// Re-check: split may switch this off for capped leaves within the delay.
							if (!this.autoHeightEnabled || !this.canvas?.nodes?.has(this.id)) return;
							if (typeof this.onResizeDblclick === 'function') {
								this.onResizeDblclick(createMockEvent(), "bottom");
							}
						}, AUTO_HEIGHT_BLUR_DELAY_MS);
					}

					return result;
				};
			};
		}

		if (Object.keys(methodsToPatch).length === 0) return false;

		plugin.register(around(baseProto as AutoHeightProto, methodsToPatch));
		patched = true;
		return true;
	};

	plugin.registerLazyPatcher(patch);
}

/**
 * Writes the user's configured default sizes into a Canvas instance's config so that
 * every native creation path (double-click, paste, programmatic createTextNode/createFileNode)
 * picks them up. Touches in-memory state only.
 */
export function applyDefaultNodeSizeToCanvas(canvas: Canvas, settings: EnhancedCanvasSettings): void {
	if (!canvas?.config) return;

	const textDim = canvas.config.defaultTextNodeDimensions;
	if (!textDim || textDim.width !== settings.defaultTextNodeWidth || textDim.height !== settings.defaultTextNodeHeight) {
		canvas.config.defaultTextNodeDimensions = {
			width: settings.defaultTextNodeWidth,
			height: settings.defaultTextNodeHeight,
		};
	}

	const fileDim = canvas.config.defaultFileNodeDimensions;
	if (!fileDim || fileDim.width !== settings.defaultFileNodeWidth || fileDim.height !== settings.defaultFileNodeHeight) {
		canvas.config.defaultFileNodeDimensions = {
			width: settings.defaultFileNodeWidth,
			height: settings.defaultFileNodeHeight,
		};
	}
}

export function applyDefaultNodeSizeToAllOpenCanvases(app: App, settings: EnhancedCanvasSettings): void {
	for (const leaf of app.workspace.getLeavesOfType('canvas')) {
		if (isCanvasView(leaf.view)) {
			applyDefaultNodeSizeToCanvas(leaf.view.canvas, settings);
		}
	}
}

export function registerCanvasDefaultNodeSize(plugin: EnhancedCanvas): void {
	const apply = () => applyDefaultNodeSizeToAllOpenCanvases(plugin.app, plugin.settings);

	plugin.registerEvent(plugin.app.workspace.on('layout-change', apply));
	plugin.app.workspace.onLayoutReady(apply);
	apply();
}

/**
 * Canvas caches its on-screen rect and only refreshes it in onResize. Stacked
 * tabs slide by scrolling their tab container, which moves the canvas without
 * resizing it, so pointer coordinates drift. Re-run onResize on that scroll
 * (the same event Obsidian uses to lay out stacked tabs).
 */
export function registerStackedTabScrollFix(plugin: EnhancedCanvas): void {
	let stopStackWatch: (() => void) | null = null;
	let unloaded = false;

	plugin.register(() => {
		unloaded = true;
		stopStackWatch?.();
		stopStackWatch = null;
	});

	plugin.registerEvent(
		plugin.app.workspace.on('active-leaf-change', (leaf) => {
			stopStackWatch?.();
			stopStackWatch = null;
			if (unloaded) return;

			if (!leaf || !leaf.parent?.isStacked) return;
			const view = leaf.view;
			if (!isCanvasView(view)) return;

			view.onResize();

			const scroller = view.containerEl.closest('.workspace-tab-container');
			const win = scroller?.win ?? view.containerEl.win ?? window;
			let stopped = false;

			const settle = win.setTimeout(() => {
				if (!unloaded && !stopped && view.containerEl.isConnected) {
					view.onResize();
				}
			}, STACKED_TAB_SETTLE_MS); // after the slide-in transition

			if (!scroller) {
				stopStackWatch = () => {
					stopped = true;
					win.clearTimeout(settle);
				};
				return;
			}

			let frame = 0;
			const onScroll = () => {
				if (frame || unloaded || stopped) return;
				frame = win.requestAnimationFrame(() => {
					frame = 0;
					if (!unloaded && !stopped && view.containerEl.isConnected) {
						view.onResize();
					}
				});
			};
			scroller.addEventListener('scroll', onScroll, { passive: true });
			stopStackWatch = () => {
				stopped = true;
				win.clearTimeout(settle);
				scroller.removeEventListener('scroll', onScroll);
				if (frame) {
					win.cancelAnimationFrame(frame);
					frame = 0;
				}
			};
		})
	);
}

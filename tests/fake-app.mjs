import {
	FrontmatterSync,
	ItemView,
	Notice,
	TFile,
	TFolder,
} from './load.mjs';

if (typeof globalThis.window === 'undefined') {
	globalThis.window = {};
}

function clone(value) {
	return structuredClone(value);
}

function stripExt(name) {
	const dot = name.lastIndexOf('.');
	return dot <= 0 ? name : name.slice(0, dot);
}

function basenameOf(p) {
	const slash = p.lastIndexOf('/');
	return slash === -1 ? p : p.slice(slash + 1);
}

export async function flushAsync(turns = 8) {
	for (let i = 0; i < turns; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

export function createFakeApp(options = {}) {
	globalThis.window = globalThis.window ?? {};
	delete globalThis.window.enhancedCanvasCleanup;
	Notice.messages.length = 0;

	/** @type {Map<string, { file: InstanceType<typeof TFile>, content: string, frontmatter: Record<string, unknown> }>} */
	const files = new Map();
	/** Separate cache map so cache can lag behind real frontmatter. */
	const cache = new Map();
	/** @type {Record<string, Record<string, number>>} */
	const resolvedLinks = {};
	/** @type {Array<{ path: string, beforeKeys: string[], afterKeys: string[], after: Record<string, unknown> }>} */
	const fmCalls = [];
	/** @type {Array<{ type: string, path?: string, enableFrontmatter?: boolean }>} */
	const events = [];
	/** @type {Set<string>} */
	const failWritePaths = new Set();
	/** @type {Set<string>} */
	const failReadPaths = new Set();
	/** Optional hooks invoked during async I/O (tests use these to flip settings mid-flight). */
	const hooks = { onProcessFrontMatter: null, onCachedRead: null };
	/** @type {Array<{ view: InstanceType<typeof FakeCanvasView> }>} */
	const canvasLeaves = [];
	const layoutReadyCbs = [];
	const eventHandlers = new Map();
	const cleanups = [];

	class FakeCanvasView extends ItemView {
		constructor(leaf, file, canvas) {
			super(leaf);
			this.file = file;
			this.canvas = canvas;
		}

		getViewType() {
			return 'canvas';
		}
	}

	// Methods live on class prototypes so monkey-around patches Reflect.getPrototypeOf.
	class FakeCanvas {
		constructor(file, data = { nodes: [], edges: [] }) {
			this.view = new FakeCanvasView(null, file, this);
			this.view.leaf = { view: this.view };
			this._data = clone(data);
			this.nodes = new Map();
			this.edges = new Map();
			this.isClearing = false;
		}

		getData() {
			return clone(this._data);
		}

		setData(data) {
			this._data = clone(data);
		}

		addNode(node) {
			this.nodes.set(node.id, node);
			if (!this._data.nodes.some((n) => n.id === node.id)) {
				this._data.nodes.push({
					id: node.id,
					type: 'file',
					file: node.filePath,
				});
			}
			return node;
		}

		removeNode(node) {
			this.nodes.delete(node.id);
			this._data.nodes = this._data.nodes.filter((n) => n.id !== node.id);
		}

		addEdge(edge) {
			this.edges.set(edge.id, edge);
			if (!this._data.edges.some((e) => e.id === edge.id)) {
				this._data.edges.push({
					id: edge.id,
					fromNode: edge.from.node.id,
					toNode: edge.to.node.id,
				});
			}
			return edge;
		}

		removeEdge(edge) {
			this.edges.delete(edge.id);
			this._data.edges = this._data.edges.filter((e) => e.id !== edge.id);
		}

		clear() {
			for (const edge of Array.from(this.edges.values())) {
				this.removeEdge(edge);
			}
			for (const node of Array.from(this.nodes.values())) {
				this.removeNode(node);
			}
		}
	}

	class FakeEdge {
		constructor(canvas, fromNode, toNode, id) {
			this.id = id;
			this.canvas = canvas;
			this.from = { node: fromNode };
			this.to = { node: toNode };
		}

		update() {}
	}

	class FakeFileManager {
		async processFrontMatter(file, fn) {
			const record = files.get(file.path);
			if (!record) {
				throw new Error(`Missing file: ${file.path}`);
			}
			if (failWritePaths.has(file.path)) {
				events.push({ type: 'processFrontMatter-fail', path: file.path });
				throw new Error(`Write failed: ${file.path}`);
			}
			events.push({ type: 'processFrontMatter', path: file.path });
			const beforeKeys = Object.keys(record.frontmatter);
			fn(record.frontmatter);
			fmCalls.push({
				path: file.path,
				beforeKeys,
				afterKeys: Object.keys(record.frontmatter),
				after: clone(record.frontmatter),
			});
			hooks.onProcessFrontMatter?.(file);
		}

		generateMarkdownLink(targetFile) {
			return `[[${stripExt(targetFile.name)}]]`;
		}

		async trashFile(file) {
			events.push({ type: 'trashFile', path: file.path });
			if (file instanceof TFile) {
				file.deleted = true;
				files.delete(file.path);
			}
		}

		async renameFile(file, newPath) {
			events.push({ type: 'renameFile', path: file.path });
			if (file instanceof TFile) {
				const record = files.get(file.path);
				files.delete(file.path);
				file.setPath(newPath);
				if (record) {
					files.set(newPath, record);
				}
			}
		}
	}

	const vault = {
		getFileByPath(filePath) {
			return files.get(filePath)?.file ?? null;
		},
		getFiles() {
			return Array.from(files.values(), (r) => r.file);
		},
		getMarkdownFiles() {
			return Array.from(files.values(), (r) => r.file).filter((f) => f.extension === 'md');
		},
		async read(file) {
			if (failReadPaths.has(file.path)) {
				throw new Error(`Read failed: ${file.path}`);
			}
			const record = files.get(file.path);
			if (!record) throw new Error(`Missing file: ${file.path}`);
			return record.content;
		},
		async cachedRead(file) {
			if (failReadPaths.has(file.path)) {
				throw new Error(`Read failed: ${file.path}`);
			}
			const record = files.get(file.path);
			if (!record) throw new Error(`Missing file: ${file.path}`);
			hooks.onCachedRead?.(file);
			return record.content;
		},
	};

	const metadataCache = {
		resolvedLinks,
		getFileCache(file) {
			const fm = cache.get(file.path);
			return fm ? { frontmatter: fm } : null;
		},
		getFirstLinkpathDest(linkpath) {
			const normalized = linkpath.trim();
			for (const { file } of files.values()) {
				if (
					file.path === normalized ||
					file.path === `${normalized}.md` ||
					file.basename === normalized ||
					file.name === normalized ||
					basenameOf(file.path) === normalized
				) {
					return file;
				}
			}
			return null;
		},
		getBacklinksForFile(targetFile) {
			const data = new Map();
			for (const [sourcePath, links] of Object.entries(resolvedLinks)) {
				if (targetFile.path in links) {
					data.set(sourcePath, []);
				}
			}
			return { data };
		},
	};

	const emitWorkspace = (name, ...args) => {
		for (const cb of eventHandlers.get(name) ?? []) {
			cb(...args);
		}
	};

	const workspace = {
		getLeavesOfType(type) {
			return type === 'canvas' ? canvasLeaves : [];
		},
		getActiveViewOfType() {
			return canvasLeaves[0]?.view ?? null;
		},
		onLayoutReady(cb) {
			layoutReadyCbs.push(cb);
		},
		on(name, cb) {
			let list = eventHandlers.get(name);
			if (!list) {
				list = [];
				eventHandlers.set(name, list);
			}
			list.push(cb);
			return { name, cb };
		},
		offref(ref) {
			const list = eventHandlers.get(ref.name);
			if (!list) return;
			const idx = list.indexOf(ref.cb);
			if (idx !== -1) list.splice(idx, 1);
		},
	};

	const fileManager = new FakeFileManager();
	const app = { vault, metadataCache, fileManager, workspace };

	const settings = {
		enableFrontmatter: options.enableFrontmatter ?? true,
		enableCustomCSS: true,
		defaultTextNodeWidth: 250,
		defaultTextNodeHeight: 60,
		defaultFileNodeWidth: 400,
		defaultFileNodeHeight: 400,
		autoResizeOnSplit: false,
		chooseHeadingLevelOnSplit: false,
		maxAutoResizeHeight: 500,
		enableImageTextSearch: true,
		imageTextInCoreSearch: true,
	};

	const plugin = {
		app,
		settings,
		saveCount: 0,
		imageText: { systemKilled: false, engine: 'builtin', allowSystemAgain() {}, setEngine() {}, setCoreSearch() {}, async enable() {}, async turnOff() {} },
		toggleCSSClass() {},
		async saveSettings() {
			plugin.saveCount += 1;
			events.push({ type: 'saveSettings', enableFrontmatter: settings.enableFrontmatter });
		},
		register(cb) {
			cleanups.push(cb);
		},
		registerLazyPatcher(patch) {
			if (patch()) return;
			const ref1 = workspace.on('active-leaf-change', tryPatch);
			const ref2 = workspace.on('layout-change', tryPatch);
			workspace.onLayoutReady(tryPatch);
			let done = false;
			function tryPatch() {
				if (done) return;
				if (patch()) {
					done = true;
					workspace.offref(ref1);
					workspace.offref(ref2);
				}
			}
			cleanups.push(() => {
				done = true;
				workspace.offref(ref1);
				workspace.offref(ref2);
			});
		},
		unload() {
			while (cleanups.length > 0) {
				cleanups.pop()();
			}
		},
	};

	const frontmatterSync = new FrontmatterSync(plugin);
	plugin.frontmatterSync = frontmatterSync;

	let idSeq = 0;
	const nextId = (prefix) => `${prefix}-${++idSeq}`;

	function addFile(filePath, opts = {}) {
		const file = new TFile(filePath);
		const frontmatter = opts.frontmatter ? clone(opts.frontmatter) : {};
		const content = opts.content ?? '';
		files.set(filePath, { file, content, frontmatter });
		if (opts.cacheFrontmatter === null) {
			cache.delete(filePath);
		} else if (opts.cacheFrontmatter !== undefined) {
			cache.set(filePath, clone(opts.cacheFrontmatter));
		} else if (opts.frontmatter !== undefined) {
			cache.set(filePath, clone(opts.frontmatter));
		}
		return file;
	}

	function addCanvas(filePath, data = { nodes: [], edges: [] }, opts = {}) {
		const file = new TFile(filePath);
		const content = typeof data === 'string' ? data : JSON.stringify(data);
		files.set(filePath, { file, content, frontmatter: {} });
		const canvas = opts.open === false
			? null
			: new FakeCanvas(file, typeof data === 'string' ? { nodes: [], edges: [] } : data);
		if (canvas) {
			canvasLeaves.push(canvas.view.leaf);
			emitWorkspace('layout-change');
		}
		return { file, canvas };
	}

	function addFolder(folderPath, children = []) {
		return new TFolder(folderPath, children);
	}

	function createNode(canvas, file, id = nextId('node')) {
		return {
			id,
			canvas,
			file,
			filePath: file.path,
		};
	}

	function createEdge(canvas, fromNode, toNode, id = nextId('edge')) {
		return new FakeEdge(canvas, fromNode, toNode, id);
	}

	function setRealFrontmatter(filePath, fm) {
		const record = files.get(filePath);
		if (!record) throw new Error(`Missing file: ${filePath}`);
		record.frontmatter = clone(fm);
	}

	function getRealFrontmatter(filePath) {
		const record = files.get(filePath);
		if (!record) throw new Error(`Missing file: ${filePath}`);
		return record.frontmatter;
	}

	function setCacheFrontmatter(filePath, fm) {
		if (fm === null || fm === undefined) {
			cache.delete(filePath);
		} else {
			cache.set(filePath, clone(fm));
		}
	}

	function syncCacheFromReal(filePath) {
		if (filePath) {
			const record = files.get(filePath);
			if (record) cache.set(filePath, clone(record.frontmatter));
			return;
		}
		for (const [p, record] of files.entries()) {
			cache.set(p, clone(record.frontmatter));
		}
	}

	function setCanvasDiskContent(filePath, data) {
		const record = files.get(filePath);
		if (!record) throw new Error(`Missing canvas: ${filePath}`);
		record.content = typeof data === 'string' ? data : JSON.stringify(data);
	}

	function renameInVault(file, newPath) {
		const oldPath = file.path;
		const record = files.get(oldPath);
		files.delete(oldPath);
		file.setPath(newPath);
		if (record) files.set(newPath, record);
	}

	function deleteInVault(file) {
		file.deleted = true;
		files.delete(file.path);
	}

	function triggerLayoutReady() {
		while (layoutReadyCbs.length > 0) {
			layoutReadyCbs.shift()();
		}
	}

	function resetCalls() {
		fmCalls.length = 0;
		events.length = 0;
		plugin.saveCount = 0;
		Notice.messages.length = 0;
	}

	return {
		app,
		plugin,
		frontmatterSync,
		settings,
		fmCalls,
		events,
		failWritePaths,
		failReadPaths,
		hooks,
		resolvedLinks,
		addFile,
		addCanvas,
		addFolder,
		createNode,
		createEdge,
		setRealFrontmatter,
		getRealFrontmatter,
		setCacheFrontmatter,
		syncCacheFromReal,
		setCanvasDiskContent,
		renameInVault,
		deleteInVault,
		triggerLayoutReady,
		resetCalls,
		unload: () => plugin.unload(),
	};
}

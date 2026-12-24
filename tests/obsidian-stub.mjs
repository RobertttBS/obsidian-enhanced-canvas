// Minimal Obsidian API stub for unit tests (bundled once with the real TS sources).

function basenameFromPath(p) {
	const slash = p.lastIndexOf('/');
	return slash === -1 ? p : p.slice(slash + 1);
}

function splitName(name) {
	const dot = name.lastIndexOf('.');
	if (dot <= 0) return { basename: name, extension: '' };
	return { basename: name.slice(0, dot), extension: name.slice(dot + 1) };
}

export class TAbstractFile {
	constructor(path = '') {
		this.setPath(path);
		this.parent = null;
	}

	setPath(path) {
		this.path = path;
		this.name = basenameFromPath(path);
	}
}

export class TFile extends TAbstractFile {
	constructor(path = '') {
		super(path);
		this.stat = { ctime: 0, mtime: 0, size: 0 };
	}

	setPath(path) {
		super.setPath(path);
		const { basename, extension } = splitName(this.name);
		this.basename = basename;
		this.extension = extension;
	}
}

export class TFolder extends TAbstractFile {
	constructor(path = '', children = []) {
		super(path);
		this.children = children;
	}
}

export class Vault {
	static recurseChildren(root, cb) {
		cb(root);
		if (root instanceof TFolder) {
			for (const child of root.children) {
				Vault.recurseChildren(child, cb);
			}
		}
	}
}

/**
 * Mirrors Obsidian's debounce(cb, timeout, resetTimer):
 * returns a callable debouncer with .cancel() and .run().
 */
export function debounce(cb, timeout = 0, resetTimer = false) {
	let timer;
	let pendingArgs;
	let hasPending = false;

	const clear = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};

	const invoke = () => {
		clear();
		if (!hasPending) return;
		const args = pendingArgs;
		pendingArgs = undefined;
		hasPending = false;
		return cb(...args);
	};

	const debouncer = (...args) => {
		pendingArgs = args;
		hasPending = true;
		if (resetTimer) {
			clear();
			timer = setTimeout(invoke, timeout);
		} else if (timer === undefined) {
			timer = setTimeout(invoke, timeout);
		}
		return debouncer;
	};

	debouncer.cancel = () => {
		clear();
		pendingArgs = undefined;
		hasPending = false;
		return debouncer;
	};

	debouncer.run = () => invoke();

	return debouncer;
}

export class ItemView {
	constructor(leaf) {
		this.leaf = leaf;
	}

	getViewType() {
		return '';
	}
}

export class Notice {
	static messages = [];

	constructor(message) {
		this.message = String(message);
		Notice.messages.push(this.message);
	}
}

export const Platform = {
	isDesktop: true,
	isMobile: false,
	isWin: false,
	isLinux: false,
	isMacOS: true,
};

export function requireApiVersion() {
	return false;
}

function makeContainerEl() {
	const el = {
		_settings: [],
		empty() {
			el._settings.length = 0;
		},
	};
	return el;
}

export class PluginSettingTab {
	constructor(app, plugin) {
		this.app = app;
		this.plugin = plugin;
		this.containerEl = makeContainerEl();
	}

	display() {}
	update() {}
}

class ToggleControl {
	constructor() {
		this.value = false;
		this._onChange = null;
	}

	setValue(value) {
		this.value = Boolean(value);
		return this;
	}

	onChange(cb) {
		this._onChange = cb;
		return this;
	}

	async trigger(value) {
		this.value = Boolean(value);
		if (this._onChange) {
			await this._onChange(this.value);
		}
	}
}

class TextControl {
	constructor() {
		this.value = '';
		this._onChange = null;
	}

	setValue(value) {
		this.value = String(value);
		return this;
	}

	onChange(cb) {
		this._onChange = cb;
		return this;
	}
}

class DropdownControl {
	constructor() {
		this.value = '';
		this.options = {};
		this._onChange = null;
	}

	addOption(key, label) {
		this.options[key] = label;
		return this;
	}

	setValue(value) {
		this.value = value;
		return this;
	}

	onChange(cb) {
		this._onChange = cb;
		return this;
	}
}

class ButtonControl {
	constructor() {
		this.text = '';
		this.tooltip = '';
		this._onClick = null;
	}

	setButtonText(text) {
		this.text = text;
		return this;
	}

	setTooltip(tooltip) {
		this.tooltip = tooltip;
		return this;
	}

	onClick(cb) {
		this._onClick = cb;
		return this;
	}
}

export class Setting {
	constructor(containerEl) {
		this.containerEl = containerEl;
		this.name = '';
		this.desc = '';
		this.heading = false;
		this.controls = [];
		if (containerEl && Array.isArray(containerEl._settings)) {
			containerEl._settings.push(this);
		}
	}

	setName(name) {
		this.name = name;
		return this;
	}

	setDesc(desc) {
		this.desc = desc;
		return this;
	}

	setHeading() {
		this.heading = true;
		return this;
	}

	addToggle(cb) {
		const control = new ToggleControl();
		this.controls.push(control);
		cb(control);
		return this;
	}

	addText(cb) {
		const control = new TextControl();
		this.controls.push(control);
		cb(control);
		return this;
	}

	addDropdown(cb) {
		const control = new DropdownControl();
		this.controls.push(control);
		cb(control);
		return this;
	}

	addButton(cb) {
		const control = new ButtonControl();
		this.controls.push(control);
		cb(control);
		return this;
	}
}

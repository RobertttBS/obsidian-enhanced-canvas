import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testsDir, '..');
const srcRoot = path.resolve(process.env.EC_SRC_ROOT || repoRoot);
const obsidianStubPath = path.join(testsDir, 'obsidian-stub.mjs');

if (typeof globalThis.window === 'undefined') {
	globalThis.window = {};
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-frontmatter-tests-'));
const outfile = path.join(tmpDir, 'bundle.mjs');

const virtualEntry = `
export {
	FrontmatterSync,
	frontmatterValueToArray,
	writeLinkSet,
	canvasLinkBasename,
	ensureCanvasKeyOrder,
} from './src/FrontmatterSync.ts';
export { EnhancedCanvasSettingTab } from './src/SettingsTab.ts';
export {
	TAbstractFile,
	TFile,
	TFolder,
	Vault,
	ItemView,
	Notice,
	Platform,
	Setting,
	PluginSettingTab,
	debounce,
} from 'obsidian';
`;

const stubPlugin = {
	name: 'ec-test-stubs',
	setup(build) {
		build.onResolve({ filter: /^obsidian$/ }, () => ({
			path: obsidianStubPath,
		}));

		build.onResolve({ filter: /^\.\/ImageTextSearch$/ }, () => ({
			path: 'stub:ImageTextSearch',
			namespace: 'ec-stub',
		}));

		build.onResolve({ filter: /^\.\/CanvasEnhancements$/ }, () => ({
			path: 'stub:CanvasEnhancements',
			namespace: 'ec-stub',
		}));

		build.onLoad({ filter: /^stub:ImageTextSearch$/, namespace: 'ec-stub' }, () => ({
			contents: `export class ImageTextSearch { static canReadImages = true; static canChooseEngine = false; }`,
			loader: 'js',
		}));

		build.onLoad({ filter: /^stub:CanvasEnhancements$/, namespace: 'ec-stub' }, () => ({
			contents: `export function applyDefaultNodeSizeToAllOpenCanvases() {}`,
			loader: 'js',
		}));
	},
};

let mod;
try {
	await esbuild.build({
		stdin: {
			contents: virtualEntry,
			resolveDir: srcRoot,
			sourcefile: 'tests-entry.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile,
		nodePaths: [path.join(repoRoot, 'node_modules')],
		plugins: [stubPlugin],
		logLevel: 'silent',
	});

	mod = await import(pathToFileURL(outfile).href);
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}

export const {
	FrontmatterSync,
	frontmatterValueToArray,
	writeLinkSet,
	canvasLinkBasename,
	ensureCanvasKeyOrder,
	EnhancedCanvasSettingTab,
	TAbstractFile,
	TFile,
	TFolder,
	Vault,
	ItemView,
	Notice,
	Platform,
	Setting,
	PluginSettingTab,
	debounce,
} = mod;

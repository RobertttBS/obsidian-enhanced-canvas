import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EnhancedCanvasSettingTab, Notice } from './load.mjs';
import { createFakeApp, flushAsync } from './fake-app.mjs';

function getFrontmatterToggle(env) {
	const tab = new EnhancedCanvasSettingTab(env.app, env.plugin);
	tab.display();
	const setting = tab.containerEl._settings.find((s) => s.name === 'Enable Frontmatter Synchronization');
	assert.ok(setting, 'Frontmatter toggle setting must exist');
	const toggle = setting.controls[0];
	assert.ok(toggle, 'Frontmatter toggle control must exist');
	return toggle;
}

describe('invariant 5: flip enableFrontmatter before cleanup; off disables all mutations', () => {
	it('turning off sets enableFrontmatter=false and saves BEFORE cleanup writes, and cleanup strips while false', async () => {
		const env = createFakeApp({ enableFrontmatter: true });
		try {
			env.addCanvas('Board.canvas', {
				nodes: [{ id: 'n1', type: 'file', file: 'Note.md' }],
				edges: [],
			}, { open: false });
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[Board.canvas]]'], Board: ['[[B]]'], keep: 1 },
			});

			const toggle = getFrontmatterToggle(env);
			assert.equal(toggle.value, true);

			await toggle.trigger(false);

			assert.equal(env.settings.enableFrontmatter, false);
			assert.ok(env.events.length >= 2);
			assert.deepEqual(env.events[0], { type: 'saveSettings', enableFrontmatter: false });
			assert.deepEqual(env.events[1], { type: 'processFrontMatter', path: 'Note.md' });
			assert.deepEqual(env.getRealFrontmatter('Note.md'), { keep: 1 });
		} finally {
			env.unload();
		}
	});

	it('reverts setting and toggle to true when cleanup fails', async () => {
		const originalError = console.error;
		console.error = () => {};
		const env = createFakeApp({ enableFrontmatter: true });
		try {
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] },
			});
			env.failWritePaths.add('Note.md');

			const toggle = getFrontmatterToggle(env);
			await toggle.trigger(false);

			assert.equal(env.settings.enableFrontmatter, true);
			assert.equal(toggle.value, true);
			assert.ok(Notice.messages.some((m) => m.includes('Failed to clean up properties for 1 notes')));
			assert.deepEqual(env.events, [
				{ type: 'saveSettings', enableFrontmatter: false },
				{ type: 'processFrontMatter-fail', path: 'Note.md' },
				{ type: 'saveSettings', enableFrontmatter: true },
			]);
		} finally {
			console.error = originalError;
			env.unload();
		}
	});

	it('turning on syncs ignoring the cache', async () => {
		const env = createFakeApp({ enableFrontmatter: false });
		try {
			env.addCanvas('Board.canvas', {
				nodes: [{ id: 'n1', type: 'file', file: 'Note.md' }],
				edges: [],
			}, { open: false });
			env.addFile('Note.md', {
				frontmatter: {},
				cacheFrontmatter: { canvas: ['[[Board.canvas]]'], Board: [] },
			});

			const toggle = getFrontmatterToggle(env);
			assert.equal(toggle.value, false);

			await toggle.trigger(true);

			assert.equal(env.settings.enableFrontmatter, true);
			assert.equal(env.events[0].type, 'saveSettings');
			assert.equal(env.events[0].enableFrontmatter, true);
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md'), { canvas: ['[[Board.canvas]]'], Board: [] });
		} finally {
			env.unload();
		}
	});

	it('when enableFrontmatter is false, all mutations and patches write nothing (with queued removal before turning off)', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp({ enableFrontmatter: true });
		try {
			const { file: board, canvas } = env.addCanvas('Board.canvas', {
				nodes: [
					{ id: 'nA', type: 'file', file: 'A.md' },
					{ id: 'nB', type: 'file', file: 'B.md' },
				],
				edges: [{ id: 'e1', fromNode: 'nA', toNode: 'nB' }],
			});
			env.frontmatterSync.register();

			const a = env.addFile('A.md', {
				content: '---\ncanvas:\n  - "[[Board.canvas]]"\nBoard:\n  - "[[B]]"\n---\n',
				frontmatter: { canvas: ['[[Board.canvas]]'], Board: ['[[B]]'] },
			});
			const b = env.addFile('B.md', { frontmatter: {} });
			const nA = env.createNode(canvas, a, 'nA');
			const nB = env.createNode(canvas, b, 'nB');
			canvas.addNode(nA);
			canvas.addNode(nB);
			const edge = env.createEdge(canvas, nA, nB, 'e1');
			canvas.addEdge(edge);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resolvedLinks['A.md'] = { 'B.md': 1 };

			// Positive control while enabled: addProperty on B writes.
			env.resetCalls();
			env.setCacheFrontmatter('B.md', {});
			env.frontmatterSync.addProperty({ file: 'B.md' }, board);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);

			// Queue an edge removal while still enabled, then turn off before debounce fires.
			env.resetCalls();
			canvas.removeEdge(edge);
			env.settings.enableFrontmatter = false;
			t.mock.timers.tick(500);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);

			// Exercise every mutation path while disabled.
			env.setCacheFrontmatter('B.md', {});
			env.frontmatterSync.addProperty({ file: 'B.md' }, board);
			await env.frontmatterSync.removeProperty({ file: 'A.md' }, board);
			env.frontmatterSync.renameProperty({ file: 'A.md' }, 'Board.canvas', 'New.canvas');
			await env.frontmatterSync.removeAllProperty(canvas, canvas.getData());
			await env.frontmatterSync.syncAllCanvasProperties(true);

			// Edge add & removal while disabled.
			const e2 = env.createEdge(canvas, nA, nB, 'e2');
			canvas.addEdge(e2);
			canvas.removeEdge(e2);
			t.mock.timers.tick(500);
			await flushAsync();

			// fileManager trashFile & renameFile patches while disabled.
			await env.app.fileManager.renameFile(board, 'Renamed.canvas');
			await env.app.fileManager.trashFile(board);
			await env.app.fileManager.trashFile(b);
			await flushAsync();

			assert.equal(env.fmCalls.length, 0);
		} finally {
			env.unload();
		}
	});

	it('edge-add flush stops after first note when enableFrontmatter flips off mid-flush', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const run = async (flipMidFlush) => {
			const env = createFakeApp({ enableFrontmatter: true });
			try {
				const { canvas } = env.addCanvas('Board.canvas');
				env.frontmatterSync.register();

				const a = env.addFile('A.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const b = env.addFile('B.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const c = env.addFile('C.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const nA = env.createNode(canvas, a, 'nA');
				const nB = env.createNode(canvas, b, 'nB');
				const nC = env.createNode(canvas, c, 'nC');
				canvas.addNode(nA);
				canvas.addNode(nB);
				canvas.addNode(nC);
				await flushAsync();
				env.resetCalls();

				if (flipMidFlush) {
					env.hooks.onProcessFrontMatter = () => {
						env.settings.enableFrontmatter = false;
					};
				}

				canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
				canvas.addEdge(env.createEdge(canvas, nC, nB, 'e2'));
				t.mock.timers.tick(500);
				await flushAsync();
				return env.fmCalls.length;
			} finally {
				env.unload();
			}
		};

		// Positive control: both source notes are written when staying enabled.
		assert.equal(await run(false), 2);
		assert.equal(await run(true), 1);
	});

	it('edge-removal flush stops after first note when enableFrontmatter flips off mid-flush', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const run = async (flipMidFlush) => {
			const env = createFakeApp({ enableFrontmatter: true });
			try {
				const { canvas } = env.addCanvas('Board.canvas');
				env.frontmatterSync.register();

				const a = env.addFile('A.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const b = env.addFile('B.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const c = env.addFile('C.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const nA = env.createNode(canvas, a, 'nA');
				const nB = env.createNode(canvas, b, 'nB');
				const nC = env.createNode(canvas, c, 'nC');
				canvas.addNode(nA);
				canvas.addNode(nB);
				canvas.addNode(nC);
				const e1 = env.createEdge(canvas, nA, nB, 'e1');
				const e2 = env.createEdge(canvas, nC, nB, 'e2');
				canvas.addEdge(e1);
				canvas.addEdge(e2);
				t.mock.timers.tick(500);
				await flushAsync();
				env.syncCacheFromReal('A.md');
				env.syncCacheFromReal('C.md');
				env.resetCalls();

				if (flipMidFlush) {
					env.hooks.onProcessFrontMatter = () => {
						env.settings.enableFrontmatter = false;
					};
				}

				canvas.removeEdge(e1);
				canvas.removeEdge(e2);
				t.mock.timers.tick(500);
				await flushAsync();
				return env.fmCalls.length;
			} finally {
				env.unload();
			}
		};

		// Positive control: both source notes are written when staying enabled.
		assert.equal(await run(false), 2);
		assert.equal(await run(true), 1);
	});

	it('syncAllCanvasProperties writes nothing when enableFrontmatter flips off during cachedRead', async () => {
		const run = async (flipDuringRead) => {
			const env = createFakeApp({ enableFrontmatter: true });
			try {
				env.addCanvas('Board.canvas', {
					nodes: [{ id: 'n1', type: 'file', file: 'A.md' }],
					edges: [],
				}, { open: false });
				env.addFile('A.md', { frontmatter: {}, cacheFrontmatter: {} });

				if (flipDuringRead) {
					env.hooks.onCachedRead = () => {
						env.settings.enableFrontmatter = false;
					};
				}

				await env.frontmatterSync.syncAllCanvasProperties(false);
				return env.fmCalls.length;
			} finally {
				env.unload();
			}
		};

		// Positive control: writes when staying enabled.
		assert.equal(await run(false), 1);
		assert.equal(await run(true), 0);
	});

	it('removeEdge while off does not flush even if enableFrontmatter turns on before 500ms', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const run = async (disableAtEnqueue) => {
			const env = createFakeApp({ enableFrontmatter: true });
			try {
				const { canvas } = env.addCanvas('Board.canvas');
				env.frontmatterSync.register();

				const a = env.addFile('A.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const b = env.addFile('B.md');
				const nA = env.createNode(canvas, a, 'nA');
				const nB = env.createNode(canvas, b, 'nB');
				canvas.addNode(nA);
				canvas.addNode(nB);
				const edge = env.createEdge(canvas, nA, nB, 'e1');
				canvas.addEdge(edge);
				t.mock.timers.tick(500);
				await flushAsync();
				env.syncCacheFromReal('A.md');
				env.resetCalls();

				if (disableAtEnqueue) env.settings.enableFrontmatter = false;
				canvas.removeEdge(edge);
				t.mock.timers.tick(100);
				env.settings.enableFrontmatter = true;
				t.mock.timers.tick(500);
				await flushAsync();
				return env.fmCalls.length;
			} finally {
				env.unload();
			}
		};

		// Positive control: removing while enabled writes after 500ms.
		assert.equal(await run(false), 1);
		assert.equal(await run(true), 0);
	});

	it('edge endpoint change while off does not flush even if enableFrontmatter turns on before 500ms', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const run = async (disableAtUpdate) => {
			const env = createFakeApp({ enableFrontmatter: true });
			try {
				const { canvas } = env.addCanvas('Board.canvas');
				env.frontmatterSync.register();

				const a = env.addFile('A.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const b = env.addFile('B.md');
				const c = env.addFile('C.md');
				const nA = env.createNode(canvas, a, 'nA');
				const nB = env.createNode(canvas, b, 'nB');
				const nC = env.createNode(canvas, c, 'nC');
				canvas.addNode(nA);
				canvas.addNode(nB);
				canvas.addNode(nC);
				const edge = env.createEdge(canvas, nA, nB, 'e1');
				canvas.addEdge(edge);
				t.mock.timers.tick(500);
				await flushAsync();
				env.syncCacheFromReal('A.md');
				env.resetCalls();

				// Record baseline connectivity.
				edge.update();

				if (disableAtUpdate) env.settings.enableFrontmatter = false;
				edge.to = { node: nC };
				canvas.setData({
					nodes: [
						{ id: nA.id, type: 'file', file: 'A.md' },
						{ id: nB.id, type: 'file', file: 'B.md' },
						{ id: nC.id, type: 'file', file: 'C.md' },
					],
					edges: [{ id: edge.id, fromNode: nA.id, toNode: nC.id }],
				});
				edge.update();
				t.mock.timers.tick(100);
				env.settings.enableFrontmatter = true;
				t.mock.timers.tick(500);
				await flushAsync();
				return env.fmCalls.length;
			} finally {
				env.unload();
			}
		};

		// Positive control: endpoint change while enabled writes after 500ms.
		assert.equal(await run(false), 1);
		assert.equal(await run(true), 0);
	});

	it('addEdge while off does not flush even if enableFrontmatter turns on before 500ms', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const run = async (disableAtAdd) => {
			const env = createFakeApp({ enableFrontmatter: true });
			try {
				const { canvas } = env.addCanvas('Board.canvas');
				env.frontmatterSync.register();

				const a = env.addFile('A.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const b = env.addFile('B.md');
				const nA = env.createNode(canvas, a, 'nA');
				const nB = env.createNode(canvas, b, 'nB');
				canvas.addNode(nA);
				canvas.addNode(nB);
				await flushAsync();
				env.resetCalls();

				if (disableAtAdd) env.settings.enableFrontmatter = false;
				canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
				t.mock.timers.tick(100);
				env.settings.enableFrontmatter = true;
				t.mock.timers.tick(500);
				await flushAsync();
				return env.fmCalls.length;
			} finally {
				env.unload();
			}
		};

		// Positive control: addEdge while enabled writes after 500ms.
		assert.equal(await run(false), 1);
		assert.equal(await run(true), 0);
	});

	it('edge add queued while on writes nothing if enableFrontmatter turns off before 500ms', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const run = async (disableBeforeFlush) => {
			const env = createFakeApp({ enableFrontmatter: true });
			try {
				const { canvas } = env.addCanvas('Board.canvas');
				env.frontmatterSync.register();

				const a = env.addFile('A.md', { frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] } });
				const b = env.addFile('B.md');
				const nA = env.createNode(canvas, a, 'nA');
				const nB = env.createNode(canvas, b, 'nB');
				canvas.addNode(nA);
				canvas.addNode(nB);
				await flushAsync();
				env.resetCalls();

				canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
				if (disableBeforeFlush) env.settings.enableFrontmatter = false;
				t.mock.timers.tick(500);
				await flushAsync();
				return env.fmCalls.length;
			} finally {
				env.unload();
			}
		};

		// Positive control: writes when staying enabled.
		assert.equal(await run(false), 1);
		assert.equal(await run(true), 0);
	});
});

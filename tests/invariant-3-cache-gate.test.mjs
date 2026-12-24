import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeApp, flushAsync } from './fake-app.mjs';

describe('invariant 3: metadata cache is a gate only, never the source of truth', () => {
	it('up-to-date cache causes zero processFrontMatter calls across addProperty, removeProperty, syncAll, and edge add', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { file: board, canvas } = env.addCanvas('Board.canvas');
			env.frontmatterSync.register();

			const a = env.addFile('A.md', {
				frontmatter: { canvas: ['[[Board.canvas]]'], Board: ['[[B]]'] },
			});
			const b = env.addFile('B.md', {
				frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] },
			});
			const nA = env.createNode(canvas, a, 'nA');
			const nB = env.createNode(canvas, b, 'nB');
			canvas.addNode(nA);
			canvas.addNode(nB);
			env.setCanvasDiskContent('Board.canvas', {
				nodes: [
					{ id: 'nA', type: 'file', file: 'A.md' },
					{ id: 'nB', type: 'file', file: 'B.md' },
				],
				edges: [{ id: 'e1', fromNode: 'nA', toNode: 'nB' }],
			});
			await flushAsync();
			env.resetCalls();

			// addProperty (up-to-date cache)
			env.frontmatterSync.addProperty({ file: 'A.md' }, board);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);

			// syncAll (up-to-date cache)
			await env.frontmatterSync.syncAllCanvasProperties(false);
			assert.equal(env.fmCalls.length, 0);

			// edge add (up-to-date cache)
			canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
			t.mock.timers.tick(500);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);

			// removeProperty (cache has neither canvas link nor key)
			env.setCacheFrontmatter('B.md', { other: 1 });
			await env.frontmatterSync.removeProperty({ file: 'B.md' }, board);
			assert.equal(env.fmCalls.length, 0);

			// Positive control: stale cache DOES trigger a write.
			env.setCacheFrontmatter('A.md', {});
			env.frontmatterSync.addProperty({ file: 'A.md' }, board);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
		} finally {
			env.unload();
		}
	});

	it('stale cache: decisions read real frontmatter (no duplicates, user-added links preserved)', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { file: board, canvas } = env.addCanvas('Board.canvas');
			env.frontmatterSync.register();

			// Real frontmatter already has the canvas link, [[B]], and a user-added [[User]].
			// Cache lags behind and is empty.
			const a = env.addFile('A.md', {
				frontmatter: { canvas: ['[[Board.canvas]]'], Board: ['[[B]]', '[[User]]'] },
				cacheFrontmatter: {},
			});
			const b = env.addFile('B.md', {
				frontmatter: { canvas: ['[[Board.canvas]]'], Board: [] },
			});
			const nA = env.createNode(canvas, a, 'nA');
			const nB = env.createNode(canvas, b, 'nB');
			canvas.addNode(nA);
			canvas.addNode(nB);
			env.setCanvasDiskContent('Board.canvas', {
				nodes: [
					{ id: 'nA', type: 'file', file: 'A.md' },
					{ id: 'nB', type: 'file', file: 'B.md' },
				],
				edges: [{ id: 'e1', fromNode: 'nA', toNode: 'nB' }],
			});
			await flushAsync();
			env.resetCalls();

			// addProperty sees stale cache, writes, but does NOT duplicate [[Board.canvas]].
			env.frontmatterSync.addProperty({ file: 'A.md' }, board);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').canvas, ['[[Board.canvas]]']);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]', '[[User]]']);

			// syncAll sees stale cache, writes, preserves [[User]], no duplicate [[B]] or [[Board.canvas]].
			env.resetCalls();
			await env.frontmatterSync.syncAllCanvasProperties(false);
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').canvas, ['[[Board.canvas]]']);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]', '[[User]]']);

			// edge add sees stale cache, writes, preserves [[User]], no duplicate [[B]].
			env.resetCalls();
			canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
			t.mock.timers.tick(500);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]', '[[User]]']);

			// removeProperty sees stale cache claiming Board/canvas still exist when real frontmatter already lost them.
			env.setRealFrontmatter('A.md', { canvas: ['[[Other.canvas]]'], keep: 1 });
			env.setCacheFrontmatter('A.md', { canvas: ['[[Board.canvas]]', '[[Other.canvas]]'], Board: ['[[B]]'], keep: 1 });
			env.resetCalls();
			await env.frontmatterSync.removeProperty({ file: 'A.md' }, board);
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md'), { canvas: ['[[Other.canvas]]'], keep: 1 });
		} finally {
			env.unload();
		}
	});

	it('syncAllCanvasProperties(true) ignores an up-to-date cache', async () => {
		const env = createFakeApp();
		try {
			env.addFile('A.md', {
				frontmatter: {},
				cacheFrontmatter: { canvas: ['[[Board.canvas]]'], Board: [] },
			});
			env.addCanvas('Board.canvas', {
				nodes: [{ id: 'n1', type: 'file', file: 'A.md' }],
				edges: [],
			}, { open: false });

			await env.frontmatterSync.syncAllCanvasProperties(false);
			assert.equal(env.fmCalls.length, 0);

			await env.frontmatterSync.syncAllCanvasProperties(true);
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md'), { canvas: ['[[Board.canvas]]'], Board: [] });
		} finally {
			env.unload();
		}
	});

	it('syncAllCanvasProperties across several canvases writes each note at most once', async () => {
		const env = createFakeApp();
		try {
			env.addFile('Shared.md', { frontmatter: {}, cacheFrontmatter: {} });
			env.addFile('B.md', { frontmatter: {}, cacheFrontmatter: {} });
			env.addCanvas('One.canvas', {
				nodes: [
					{ id: '1', type: 'file', file: 'Shared.md' },
					{ id: '2', type: 'file', file: 'B.md' },
				],
				edges: [{ id: 'e1', fromNode: '1', toNode: '2' }],
			}, { open: false });
			env.addCanvas('Two.canvas', {
				nodes: [{ id: '1', type: 'file', file: 'Shared.md' }],
				edges: [],
			}, { open: false });
			env.addCanvas('Three.canvas', {
				nodes: [{ id: '1', type: 'file', file: 'Shared.md' }],
				edges: [],
			}, { open: false });

			await env.frontmatterSync.syncAllCanvasProperties(false);

			const sharedCalls = env.fmCalls.filter((c) => c.path === 'Shared.md');
			assert.equal(sharedCalls.length, 1);
			const fm = env.getRealFrontmatter('Shared.md');
			assert.deepEqual(fm.canvas.sort(), ['[[One.canvas]]', '[[Three.canvas]]', '[[Two.canvas]]']);
			assert.deepEqual(fm.One, ['[[B]]']);
			assert.deepEqual(fm.Two, []);
			assert.deepEqual(fm.Three, []);
		} finally {
			env.unload();
		}
	});
});

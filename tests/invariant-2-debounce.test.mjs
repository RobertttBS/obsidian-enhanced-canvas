import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeApp, flushAsync } from './fake-app.mjs';

function setupBoard(env, canvasPath = 'Board.canvas') {
	const { file, canvas } = env.addCanvas(canvasPath);
	env.frontmatterSync.register();
	const a = env.addFile('A.md', { frontmatter: { canvas: [`[[${file.name}]]`], [file.basename]: [] } });
	const b = env.addFile('B.md');
	const c = env.addFile('C.md');
	const nA = env.createNode(canvas, a, 'nA');
	const nB = env.createNode(canvas, b, 'nB');
	const nC = env.createNode(canvas, c, 'nC');
	canvas.addNode(nA);
	canvas.addNode(nB);
	canvas.addNode(nC);
	return { file, canvas, a, b, c, nA, nB, nC };
}

describe('invariant 2: edge syncs are debounced (500ms)', () => {
	it('addEdge writes nothing at 499ms and writes at 500ms', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB } = setupBoard(env);
			await flushAsync();
			env.resetCalls();

			canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
			t.mock.timers.tick(499);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);

			t.mock.timers.tick(1);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]']);
		} finally {
			env.unload();
		}
	});

	it('removeEdge writes nothing at 499ms and writes at 500ms', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB } = setupBoard(env);
			const edge = env.createEdge(canvas, nA, nB, 'e1');
			canvas.addEdge(edge);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			canvas.removeEdge(edge);
			t.mock.timers.tick(499);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]']);

			t.mock.timers.tick(1);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
			assert.equal('Board' in env.getRealFrontmatter('A.md'), false);
		} finally {
			env.unload();
		}
	});

	it('resets debounce timer on repeated addEdge and removeEdge', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB, nC } = setupBoard(env);
			await flushAsync();
			env.resetCalls();

			const e1 = env.createEdge(canvas, nA, nB, 'e1');
			const e2 = env.createEdge(canvas, nA, nC, 'e2');
			canvas.addEdge(e1);
			t.mock.timers.tick(300);
			canvas.addEdge(e2);
			t.mock.timers.tick(499);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);

			t.mock.timers.tick(1);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]', '[[C]]']);

			env.syncCacheFromReal('A.md');
			env.resetCalls();

			canvas.removeEdge(e1);
			t.mock.timers.tick(300);
			canvas.removeEdge(e2);
			t.mock.timers.tick(499);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);

			t.mock.timers.tick(1);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
			assert.equal('Board' in env.getRealFrontmatter('A.md'), false);
		} finally {
			env.unload();
		}
	});

	it('batches many edges from one note into a single write', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB, nC } = setupBoard(env);
			const d = env.addFile('D.md');
			const nD = env.createNode(canvas, d, 'nD');
			canvas.addNode(nD);
			await flushAsync();
			env.resetCalls();

			canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
			canvas.addEdge(env.createEdge(canvas, nA, nC, 'e2'));
			canvas.addEdge(env.createEdge(canvas, nA, nD, 'e3'));
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]', '[[C]]', '[[D]]']);
		} finally {
			env.unload();
		}
	});

	it('remove then re-add within debounce keeps the link', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB } = setupBoard(env);
			const edge = env.createEdge(canvas, nA, nB, 'e1');
			canvas.addEdge(edge);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			canvas.removeEdge(edge);
			t.mock.timers.tick(200);
			canvas.addEdge(env.createEdge(canvas, nA, nB, 'e2'));
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 0);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]']);
		} finally {
			env.unload();
		}
	});

	it('open with partial data then full data before flush strips no valid link', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB, nC } = setupBoard(env);
			env.setRealFrontmatter('A.md', { canvas: ['[[Board.canvas]]'], Board: ['[[B]]', '[[C]]'] });
			env.syncCacheFromReal('A.md');
			env.resolvedLinks['A.md'] = { 'B.md': 1, 'C.md': 1 };
			env.resetCalls();

			// Partial import: only A->B exists at first.
			canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
			t.mock.timers.tick(200);
			// Full data arrives before 500ms flush.
			canvas.addEdge(env.createEdge(canvas, nA, nC, 'e2'));
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 0);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]', '[[C]]']);
		} finally {
			env.unload();
		}
	});

	it('ignores geometry-only edge.update() and syncs endpoint changes', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB, nC } = setupBoard(env);
			const edge = env.createEdge(canvas, nA, nB, 'e1');
			canvas.addEdge(edge);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			// Clear the link from both real and cached frontmatter so the cache gate cannot hide a spurious queue.
			env.setRealFrontmatter('A.md', { canvas: ['[[Board.canvas]]'] });
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			// First update sets baseline, second with same endpoints is geometry-only.
			edge.update();
			edge.update();
			t.mock.timers.tick(500);
			await flushAsync();
			assert.equal(env.fmCalls.length, 0);
			assert.equal('Board' in env.getRealFrontmatter('A.md'), false);

			// Positive control: endpoint change queues and writes.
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
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[C]]']);
		} finally {
			env.unload();
		}
	});

	it('unload cancels pending edge add and removal flushes', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB, nC } = setupBoard(env);
			const e1 = env.createEdge(canvas, nA, nB, 'e1');
			canvas.addEdge(e1);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			// Positive control verified in earlier tests; queue both add and remove then unload.
			canvas.addEdge(env.createEdge(canvas, nA, nC, 'e2'));
			canvas.removeEdge(e1);
			t.mock.timers.tick(200);
			env.unload();
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 0);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]']);
		} finally {
			env.unload();
		}
	});

	it('queued removal after tab switched file reads .canvas from disk', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { file: boardFile, canvas, nA, nB, nC } = setupBoard(env);
			const { file: otherFile } = env.addCanvas('Other.canvas', { nodes: [], edges: [] }, { open: false });
			const e1 = env.createEdge(canvas, nA, nB, 'e1');
			const e2 = env.createEdge(canvas, nA, nC, 'e2');
			canvas.addEdge(e1);
			canvas.addEdge(e2);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			// Remove both in memory, switch tab to Other.canvas.
			canvas.removeEdge(e1);
			canvas.removeEdge(e2);
			canvas.view.file = otherFile;
			// On disk, A->B is gone while A->C is still present.
			env.setCanvasDiskContent(boardFile.path, {
				nodes: [
					{ id: 'nA', type: 'file', file: 'A.md' },
					{ id: 'nB', type: 'file', file: 'B.md' },
					{ id: 'nC', type: 'file', file: 'C.md' },
				],
				edges: [{ id: 'e2', fromNode: 'nA', toNode: 'nC' }],
			});
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[C]]']);
		} finally {
			env.unload();
		}
	});

	it('read or parse failure skips only that canvas and still flushes others', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const originalError = console.error;
		console.error = () => {};
		const env = createFakeApp();
		try {
			const { file: board1, canvas: c1 } = env.addCanvas('Board1.canvas');
			const { file: board2, canvas: c2 } = env.addCanvas('Board2.canvas');
			const { file: board3, canvas: c3 } = env.addCanvas('Board3.canvas');
			env.frontmatterSync.register();

			const a = env.addFile('A.md', {
				frontmatter: { canvas: ['[[Board1.canvas]]', '[[Board2.canvas]]', '[[Board3.canvas]]'], Board1: [], Board2: [], Board3: [] },
			});
			const b = env.addFile('B.md');

			const addAndFlush = (c) => {
				const nA = env.createNode(c, a, `nA-${c.view.file.basename}`);
				const nB = env.createNode(c, b, `nB-${c.view.file.basename}`);
				c.addNode(nA);
				c.addNode(nB);
				const edge = env.createEdge(c, nA, nB, `e-${c.view.file.basename}`);
				c.addEdge(edge);
				return edge;
			};

			const e1 = addAndFlush(c1);
			const e2 = addAndFlush(c2);
			const e3 = addAndFlush(c3);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			// Queue removals, switch tabs so flush reads from disk.
			c1.removeEdge(e1);
			c2.removeEdge(e2);
			c3.removeEdge(e3);
			c1.view.file = null;
			c2.view.file = null;
			c3.view.file = null;

			// Board1: read error. Board2: invalid JSON. Board3: valid empty canvas.
			env.failReadPaths.add(board1.path);
			env.setCanvasDiskContent(board2.path, '{not valid json');
			env.setCanvasDiskContent(board3.path, { nodes: [], edges: [] });

			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			const fm = env.getRealFrontmatter('A.md');
			assert.deepEqual(fm.Board1, ['[[B]]']);
			assert.deepEqual(fm.Board2, ['[[B]]']);
			assert.equal('Board3' in fm, false);
		} finally {
			console.error = originalError;
			env.unload();
		}
	});

	it('skips deleted canvas on queued removal flush', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { file: board1, canvas: c1 } = env.addCanvas('Board1.canvas');
			const { canvas: c2 } = env.addCanvas('Board2.canvas');
			env.frontmatterSync.register();

			const a = env.addFile('A.md', {
				frontmatter: { canvas: ['[[Board1.canvas]]', '[[Board2.canvas]]'], Board1: [], Board2: [] },
			});
			const b = env.addFile('B.md');

			const nA1 = env.createNode(c1, a, 'nA1');
			const nB1 = env.createNode(c1, b, 'nB1');
			c1.addNode(nA1);
			c1.addNode(nB1);
			const e1 = env.createEdge(c1, nA1, nB1, 'e1');
			c1.addEdge(e1);

			const nA2 = env.createNode(c2, a, 'nA2');
			const nB2 = env.createNode(c2, b, 'nB2');
			c2.addNode(nA2);
			c2.addNode(nB2);
			const e2 = env.createEdge(c2, nA2, nB2, 'e2');
			c2.addEdge(e2);

			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			c1.removeEdge(e1);
			c2.removeEdge(e2);
			env.deleteInVault(board1);

			t.mock.timers.tick(500);
			await flushAsync();

			// Only Board2 flushed; deleted Board1 skipped.
			assert.equal(env.fmCalls.length, 1);
			const fm = env.getRealFrontmatter('A.md');
			assert.deepEqual(fm.Board1, ['[[B]]']);
			assert.equal('Board2' in fm, false);
		} finally {
			env.unload();
		}
	});

	it('uses new basename when canvas is renamed before queued removal flushes', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { file, canvas, nA, nB } = setupBoard(env, 'Old.canvas');
			const edge = env.createEdge(canvas, nA, nB, 'e1');
			canvas.addEdge(edge);
			t.mock.timers.tick(500);
			await flushAsync();

			// Simulate canvas renamed to New.canvas with property already renamed.
			env.setRealFrontmatter('A.md', { canvas: ['[[New.canvas]]'], Old: ['[[B]]'], New: ['[[B]]'] });
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			canvas.removeEdge(edge);
			env.renameInVault(file, 'folder/New.canvas');

			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			const fm = env.getRealFrontmatter('A.md');
			assert.equal('New' in fm, false);
			assert.deepEqual(fm.Old, ['[[B]]']);
		} finally {
			env.unload();
		}
	});

	it('clear() queues no removal while direct removeEdge() does', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas, nA, nB } = setupBoard(env);
			const edge = env.createEdge(canvas, nA, nB, 'e1');
			canvas.addEdge(edge);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			canvas.clear();
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 0);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[B]]']);

			// Positive control: direct removeEdge outside clear() writes.
			canvas.addNode(nA);
			canvas.addNode(nB);
			const e2 = env.createEdge(canvas, nA, nB, 'e2');
			canvas.addEdge(e2);
			t.mock.timers.tick(500);
			await flushAsync();
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			canvas.removeEdge(e2);
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assert.equal('Board' in env.getRealFrontmatter('A.md'), false);
		} finally {
			env.unload();
		}
	});
});

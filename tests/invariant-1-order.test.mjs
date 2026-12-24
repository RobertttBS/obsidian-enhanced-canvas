import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeApp, flushAsync } from './fake-app.mjs';

function assertCanvasBefore(fm, key, expectedUnrelated) {
	const keys = Object.keys(fm);
	const canvasIdx = keys.indexOf('canvas');
	const keyIdx = keys.indexOf(key);
	assert.notEqual(canvasIdx, -1, 'canvas key must exist');
	assert.notEqual(keyIdx, -1, `${key} key must exist`);
	assert.ok(canvasIdx < keyIdx, `expected canvas before ${key}, got ${JSON.stringify(keys)}`);
	const unrelated = keys.filter((k) => k !== 'canvas' && k !== key);
	assert.deepEqual(unrelated, expectedUnrelated);
}

describe('invariant 1: canvas key precedes per-canvas keys', () => {
	it('addProperty reorders canvas before per-canvas key and keeps unrelated keys in place', async () => {
		const env = createFakeApp();
		try {
			const { file: board } = env.addCanvas('Board.canvas', { nodes: [], edges: [] }, { open: false });
			env.addFile('Note.md', {
				frontmatter: { title: 't', Board: [], mid: 1, canvas: ['[[Board.canvas]]'], tail: 2 },
				cacheFrontmatter: { title: 't' },
			});

			env.frontmatterSync.addProperty({ file: 'Note.md' }, board);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assertCanvasBefore(env.getRealFrontmatter('Note.md'), 'Board', ['title', 'mid', 'tail']);
		} finally {
			env.unload();
		}
	});

	it('renameProperty reorders canvas before renamed per-canvas key and keeps unrelated keys in place', async () => {
		const env = createFakeApp();
		try {
			env.addFile('Note.md', {
				frontmatter: { title: 't', Old: ['[[B]]'], mid: 1, canvas: ['[[Old.canvas]]'], tail: 2 },
			});

			env.frontmatterSync.renameProperty({ file: 'Note.md' }, 'Old.canvas', 'folder/New.canvas');
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assertCanvasBefore(env.getRealFrontmatter('Note.md'), 'New', ['title', 'mid', 'tail']);
		} finally {
			env.unload();
		}
	});

	it('syncAllCanvasProperties reorders canvas before per-canvas key and keeps unrelated keys in place', async () => {
		const env = createFakeApp();
		try {
			env.addFile('Note.md', {
				frontmatter: { title: 't', Board: [], mid: 1, canvas: ['[[Board.canvas]]'], tail: 2 },
			});
			env.addCanvas('Board.canvas', {
				nodes: [{ id: 'n1', type: 'file', file: 'Note.md' }],
				edges: [],
			}, { open: false });

			await env.frontmatterSync.syncAllCanvasProperties(false);

			assert.equal(env.fmCalls.length, 1);
			assertCanvasBefore(env.getRealFrontmatter('Note.md'), 'Board', ['title', 'mid', 'tail']);
		} finally {
			env.unload();
		}
	});

	it('edge-add flush reorders canvas before per-canvas key and keeps unrelated keys in place', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas } = env.addCanvas('Board.canvas');
			env.frontmatterSync.register();

			const a = env.addFile('A.md', {
				frontmatter: { title: 't', Board: [], mid: 1, canvas: ['[[Board.canvas]]'], tail: 2 },
			});
			const b = env.addFile('B.md');
			const nA = env.createNode(canvas, a, 'nA');
			const nB = env.createNode(canvas, b, 'nB');
			canvas.addNode(nA);
			canvas.addNode(nB);
			await flushAsync();
			env.resetCalls();

			canvas.addEdge(env.createEdge(canvas, nA, nB, 'e1'));
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assertCanvasBefore(env.getRealFrontmatter('A.md'), 'Board', ['title', 'mid', 'tail']);
		} finally {
			env.unload();
		}
	});

	it('edge-removal flush reorders canvas before per-canvas key and keeps unrelated keys in place', async (t) => {
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const env = createFakeApp();
		try {
			const { canvas } = env.addCanvas('Board.canvas');
			env.frontmatterSync.register();

			const a = env.addFile('A.md', {
				frontmatter: { title: 't', Board: ['[[B]]', '[[C]]'], mid: 1, canvas: ['[[Board.canvas]]'], tail: 2 },
			});
			const b = env.addFile('B.md');
			const c = env.addFile('C.md');
			const nA = env.createNode(canvas, a, 'nA');
			const nB = env.createNode(canvas, b, 'nB');
			const nC = env.createNode(canvas, c, 'nC');
			canvas.addNode(nA);
			canvas.addNode(nB);
			canvas.addNode(nC);
			const edgeAB = env.createEdge(canvas, nA, nB, 'e1');
			const edgeAC = env.createEdge(canvas, nA, nC, 'e2');
			canvas.addEdge(edgeAB);
			canvas.addEdge(edgeAC);
			t.mock.timers.tick(500);
			await flushAsync();

			env.setRealFrontmatter('A.md', { title: 't', Board: ['[[B]]', '[[C]]'], mid: 1, canvas: ['[[Board.canvas]]'], tail: 2 });
			env.syncCacheFromReal('A.md');
			env.resetCalls();

			canvas.removeEdge(edgeAB);
			t.mock.timers.tick(500);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('A.md').Board, ['[[C]]']);
			assertCanvasBefore(env.getRealFrontmatter('A.md'), 'Board', ['title', 'mid', 'tail']);
		} finally {
			env.unload();
		}
	});
});

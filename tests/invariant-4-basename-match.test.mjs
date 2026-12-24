import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeApp, flushAsync } from './fake-app.mjs';

describe('invariant 4: canvas links are matched by basename', () => {
	it('addProperty does not duplicate a rewritten link like [[folder/X.canvas|X.canvas]]', async () => {
		const env = createFakeApp();
		try {
			const { file: x } = env.addCanvas('folder/X.canvas', { nodes: [], edges: [] }, { open: false });
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[folder/X.canvas|X.canvas]]'], X: ['[[A]]'] },
				cacheFrontmatter: {},
			});

			env.frontmatterSync.addProperty({ file: 'Note.md' }, x);
			await flushAsync();

			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md').canvas, ['[[folder/X.canvas|X.canvas]]']);
			assert.deepEqual(env.getRealFrontmatter('Note.md').X, ['[[A]]']);
		} finally {
			env.unload();
		}
	});

	it('removeProperty removes [[folder/X.canvas|X.canvas]] and the X key', async () => {
		const env = createFakeApp();
		try {
			const { file: x } = env.addCanvas('folder/X.canvas', { nodes: [], edges: [] }, { open: false });
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[folder/X.canvas|X.canvas]]', '[[Other.canvas]]'], X: ['[[A]]'], Other: [] },
			});

			await env.frontmatterSync.removeProperty({ file: 'Note.md' }, x);

			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md').canvas, ['[[Other.canvas]]']);
			assert.equal('X' in env.getRealFrontmatter('Note.md'), false);
			assert.deepEqual(env.getRealFrontmatter('Note.md').Other, []);
		} finally {
			env.unload();
		}
	});

	it('syncAllCanvasProperties does not duplicate [[folder/X.canvas|X.canvas]]', async () => {
		const env = createFakeApp();
		try {
			env.addCanvas('folder/X.canvas', {
				nodes: [{ id: 'n1', type: 'file', file: 'Note.md' }],
				edges: [],
			}, { open: false });
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[folder/X.canvas|X.canvas]]'], X: [] },
				cacheFrontmatter: {},
			});

			await env.frontmatterSync.syncAllCanvasProperties(false);

			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md').canvas, ['[[folder/X.canvas|X.canvas]]']);
		} finally {
			env.unload();
		}
	});

	it('syncAllCanvasProperties skips write when up-to-date cache holds [[folder/X.canvas|X.canvas]]', async () => {
		const env = createFakeApp();
		try {
			env.addCanvas('folder/X.canvas', {
				nodes: [{ id: 'n1', type: 'file', file: 'Note.md' }],
				edges: [],
			}, { open: false });
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[folder/X.canvas|X.canvas]]'], X: [] },
			});

			await env.frontmatterSync.syncAllCanvasProperties(false);
			assert.equal(env.fmCalls.length, 0);

			// Positive control: stale cache triggers a write.
			env.setCacheFrontmatter('Note.md', {});
			await env.frontmatterSync.syncAllCanvasProperties(false);
			assert.equal(env.fmCalls.length, 1);
		} finally {
			env.unload();
		}
	});

	it('cleanupCanvasProperties removes per-canvas key referenced by rewritten link even if canvas file is gone', async () => {
		const env = createFakeApp();
		try {
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[folder/X.canvas|X.canvas]]'], X: ['[[A]]'], keep: 'yes' },
			});

			const failed = await env.frontmatterSync.cleanupCanvasProperties();

			assert.deepEqual(failed, []);
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md'), { keep: 'yes' });
		} finally {
			env.unload();
		}
	});

	it('does not falsely match a canvas whose basename contains another as a substring', async () => {
		const env = createFakeApp();
		try {
			const { file: x } = env.addCanvas('folder/X.canvas', {
				nodes: [{ id: 'n1', type: 'file', file: 'Note.md' }],
				edges: [],
			}, { open: false });
			env.addFile('Note.md', {
				frontmatter: { canvas: ['[[folder/XY.canvas|XY.canvas]]'], XY: ['[[B]]'] },
				cacheFrontmatter: { canvas: ['[[folder/XY.canvas|XY.canvas]]'], XY: ['[[B]]'] },
			});

			// addProperty for X must still add [[X.canvas]] because XY != X.
			env.frontmatterSync.addProperty({ file: 'Note.md' }, x);
			await flushAsync();
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md').canvas, ['[[folder/XY.canvas|XY.canvas]]', '[[X.canvas]]']);

			// removeProperty for X must NOT remove [[folder/XY.canvas|XY.canvas]] or XY.
			env.syncCacheFromReal('Note.md');
			env.resetCalls();
			await env.frontmatterSync.removeProperty({ file: 'Note.md' }, x);
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md').canvas, ['[[folder/XY.canvas|XY.canvas]]']);
			assert.deepEqual(env.getRealFrontmatter('Note.md').XY, ['[[B]]']);

			// syncAll for X must NOT treat XY as matching X.
			env.syncCacheFromReal('Note.md');
			env.resetCalls();
			await env.frontmatterSync.syncAllCanvasProperties(false);
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md').canvas, ['[[folder/XY.canvas|XY.canvas]]', '[[X.canvas]]']);

			// cleanupCanvasProperties must NOT remove unrelated substring key XY when only X is referenced.
			env.setRealFrontmatter('Note.md', { canvas: ['[[folder/X.canvas|X.canvas]]'], X: ['[[A]]'], XY: ['[[B]]'] });
			env.syncCacheFromReal('Note.md');
			env.resetCalls();
			await env.frontmatterSync.cleanupCanvasProperties();
			assert.equal(env.fmCalls.length, 1);
			assert.deepEqual(env.getRealFrontmatter('Note.md'), { XY: ['[[B]]'] });
		} finally {
			env.unload();
		}
	});
});

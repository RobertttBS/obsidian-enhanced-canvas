import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
	canvasLinkBasename,
	ensureCanvasKeyOrder,
	frontmatterValueToArray,
	writeLinkSet,
} from './load.mjs';

describe('pure helpers', () => {
	describe('canvasLinkBasename', () => {
		it('extracts basename from plain, folder-prefixed, aliased, and bare links', () => {
			assert.equal(canvasLinkBasename('[[Board.canvas]]'), 'Board');
			assert.equal(canvasLinkBasename('[[folder/Board.canvas]]'), 'Board');
			assert.equal(canvasLinkBasename('[[a/b/Board.canvas|Board.canvas]]'), 'Board');
			assert.equal(canvasLinkBasename('  [[folder/Board.canvas | My Alias]]  '), 'Board');
			assert.equal(canvasLinkBasename('folder/Board.canvas'), 'Board');
			assert.equal(canvasLinkBasename('[[Board]]'), 'Board');
			assert.equal(canvasLinkBasename('[[folder/Board.md]]'), 'Board.md');
		});
	});

	describe('ensureCanvasKeyOrder', () => {
		it('moves canvas just before the first target key and preserves unrelated positions', () => {
			const fm = { title: 't', Other: 1, B: [], C: [], middle: 2, canvas: ['[[B.canvas]]'], tail: 3 };
			ensureCanvasKeyOrder(fm, ['B', 'C']);
			assert.deepEqual(Object.keys(fm), ['title', 'Other', 'canvas', 'B', 'C', 'middle', 'tail']);
			assert.equal(fm.title, 't');
			assert.equal(fm.Other, 1);
			assert.equal(fm.middle, 2);
			assert.equal(fm.tail, 3);
		});

		it('is a no-op when canvas is missing, target missing, or already ordered', () => {
			const noCanvas = { B: [], a: 1 };
			ensureCanvasKeyOrder(noCanvas, ['B']);
			assert.deepEqual(Object.keys(noCanvas), ['B', 'a']);

			const noTarget = { a: 1, canvas: [] };
			ensureCanvasKeyOrder(noTarget, ['B']);
			assert.deepEqual(Object.keys(noTarget), ['a', 'canvas']);

			const ordered = { a: 1, canvas: [], b: 2, B: [] };
			ensureCanvasKeyOrder(ordered, ['B']);
			assert.deepEqual(Object.keys(ordered), ['a', 'canvas', 'b', 'B']);
		});

		it('ignores canvas itself in canvasKeys', () => {
			const fm = { a: 1, B: [], canvas: [] };
			ensureCanvasKeyOrder(fm, ['canvas', 'B']);
			assert.deepEqual(Object.keys(fm), ['a', 'canvas', 'B']);
		});
	});

	describe('frontmatterValueToArray', () => {
		it('normalizes missing, scalar, and array values', () => {
			assert.deepEqual(frontmatterValueToArray(undefined), []);
			assert.deepEqual(frontmatterValueToArray(null), []);
			assert.deepEqual(frontmatterValueToArray(42), []);
			assert.deepEqual(frontmatterValueToArray(''), []);
			assert.deepEqual(frontmatterValueToArray('   '), []);
			assert.deepEqual(frontmatterValueToArray('[[A]]'), ['[[A]]']);
			assert.deepEqual(frontmatterValueToArray(['[[A]]', '', '  ', 123, null, '[[B]]']), ['[[A]]', '[[B]]']);
		});
	});

	describe('writeLinkSet', () => {
		it('preserves scalar shape for single-item scalar, promotes to list for multiple, and deletes when empty', () => {
			const fm = { scalar: '[[A]]', list: ['[[A]]'] };
			writeLinkSet(fm, 'scalar', (links) => links);
			assert.equal(fm.scalar, '[[A]]');

			writeLinkSet(fm, 'scalar', (links) => [...links, '[[B]]']);
			assert.deepEqual(fm.scalar, ['[[A]]', '[[B]]']);

			writeLinkSet(fm, 'list', (links) => links);
			assert.deepEqual(fm.list, ['[[A]]']);

			writeLinkSet(fm, 'missing', (links) => [...links, '[[X]]']);
			assert.deepEqual(fm.missing, ['[[X]]']);

			writeLinkSet(fm, 'list', () => []);
			assert.equal('list' in fm, false);
		});
	});
});

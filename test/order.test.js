import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeOrder, moveTo } from '../src/order.js';

test('agent order fills the slots around pinned items', () => {
  assert.deepEqual(mergeOrder([{ id: 'P', index: 1 }], ['a', 'b', 'c']), ['a', 'P', 'b', 'c']);
});

test('pinned item at the top stays at the top', () => {
  assert.deepEqual(mergeOrder([{ id: 'P', index: 0 }], ['c', 'b', 'a']), ['P', 'c', 'b', 'a']);
});

test('pinned index past the end is clamped to the last slot', () => {
  assert.deepEqual(mergeOrder([{ id: 'P', index: 9 }], ['a', 'b']), ['a', 'b', 'P']);
});

test('colliding pinned indexes keep their relative order', () => {
  assert.deepEqual(
    mergeOrder([{ id: 'Q', index: 2 }, { id: 'P', index: 2 }, { id: 'R', index: 0 }], ['a']),
    ['R', 'a', 'Q', 'P'],
  );
});

test('two pins clamped to the end both fit', () => {
  assert.deepEqual(mergeOrder([{ id: 'P', index: 5 }, { id: 'Q', index: 6 }], ['a']), ['a', 'P', 'Q']);
});

test('no pins means the agent order as given', () => {
  assert.deepEqual(mergeOrder([], ['a', 'b']), ['a', 'b']);
});

test('moveTo moves and clamps', () => {
  assert.deepEqual(moveTo(['a', 'b', 'c'], 'c', 0), ['c', 'a', 'b']);
  assert.deepEqual(moveTo(['a', 'b', 'c'], 'a', 10), ['b', 'c', 'a']);
});

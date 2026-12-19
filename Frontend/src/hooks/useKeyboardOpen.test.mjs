// Run with: node --test src/hooks/useKeyboardOpen.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTextEntry, isViewportOccluded, MIN_KEYBOARD_PX } from './useKeyboardOpen.js';

const el = (tagName, extra = {}) => ({ tagName, ...extra });

test('text fields raise a keyboard', () => {
  assert.equal(isTextEntry(el('TEXTAREA')), true);
  assert.equal(isTextEntry(el('INPUT')), true);                       // type defaults to text
  assert.equal(isTextEntry(el('INPUT', { type: 'text' })), true);
  assert.equal(isTextEntry(el('INPUT', { type: 'search' })), true);
  assert.equal(isTextEntry(el('INPUT', { type: 'tel' })), true);
  assert.equal(isTextEntry(el('INPUT', { type: 'number' })), true);
  assert.equal(isTextEntry(el('INPUT', { type: 'email' })), true);
  assert.equal(isTextEntry(el('INPUT', { type: 'password' })), true);
  assert.equal(isTextEntry(el('DIV', { isContentEditable: true })), true);
});

test('controls that never raise a keyboard are ignored', () => {
  for (const type of ['button', 'checkbox', 'radio', 'file', 'submit', 'range', 'color', 'reset', 'image', 'hidden']) {
    assert.equal(isTextEntry(el('INPUT', { type })), false, type);
  }
  assert.equal(isTextEntry(el('BUTTON')), false);
  assert.equal(isTextEntry(el('DIV')), false);
  assert.equal(isTextEntry(el('A')), false);
});

test('input type is matched case-insensitively', () => {
  assert.equal(isTextEntry(el('INPUT', { type: 'CHECKBOX' })), false);
  assert.equal(isTextEntry(el('INPUT', { type: 'Email' })), true);
});

test('no focused element is not a keyboard', () => {
  assert.equal(isTextEntry(null), false);
  assert.equal(isTextEntry(undefined), false);
});

test('a keyboard-sized chunk of the viewport counts as occluded', () => {
  // 800px window, viewport shrunk to 450 => 350px covered.
  assert.equal(isViewportOccluded({ height: 450, offsetTop: 0 }, 800), true);
});

test('a browser toolbar sliding away does not count', () => {
  // 60px is a toolbar, not a keyboard.
  assert.equal(isViewportOccluded({ height: 740, offsetTop: 0 }, 800), false);
  // Exactly at the threshold is not over it.
  assert.equal(isViewportOccluded({ height: 800 - MIN_KEYBOARD_PX, offsetTop: 0 }, 800), false);
  assert.equal(isViewportOccluded({ height: 800 - MIN_KEYBOARD_PX - 1, offsetTop: 0 }, 800), true);
});

test('offsetTop is part of what is covered', () => {
  // Viewport scrolled down 200px within the layout viewport: 800 - (550 + 200) = 50.
  assert.equal(isViewportOccluded({ height: 550, offsetTop: 200 }, 800), false);
  assert.equal(isViewportOccluded({ height: 400, offsetTop: 200 }, 800), true);
});

test('nothing covered when the viewport fills the window', () => {
  assert.equal(isViewportOccluded({ height: 800, offsetTop: 0 }, 800), false);
});

test('a browser without visualViewport reports nothing, leaving focus to decide', () => {
  // This is the Android layout-resize case: measurement sees nothing because
  // innerHeight shrank too. Focus is what catches it, not this.
  assert.equal(isViewportOccluded(null, 800), false);
  assert.equal(isViewportOccluded(undefined, 800), false);
  assert.equal(isViewportOccluded({ height: 450, offsetTop: 0 }, undefined), false);
});

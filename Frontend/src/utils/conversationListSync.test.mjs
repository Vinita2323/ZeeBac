// Run with: node --test src/utils/conversationListSync.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldReloadConversations, conversationIdSet } from './conversationListSync.js';

const known = (...ids) => new Set(ids.map(String));

test('a known conversation updates in place: no refetch', () => {
  assert.equal(shouldReloadConversations(known('a', 'b'), 'a', false), false);
});

test('an unknown conversation triggers a refetch', () => {
  // The bug: this event used to be dropped, so a thread the other side started
  // stayed invisible until the page was reloaded by hand.
  assert.equal(shouldReloadConversations(known('a'), 'b', false), true);
});

test('an empty inbox refetches on the first message of a brand-new thread', () => {
  assert.equal(shouldReloadConversations(known(), 'new-thread', false), true);
});

test('a burst of messages fires only one refetch', () => {
  const ids = known();
  assert.equal(shouldReloadConversations(ids, 'x', false), true);
  // reload now in flight
  assert.equal(shouldReloadConversations(ids, 'x', true), false);
  assert.equal(shouldReloadConversations(ids, 'y', true), false);
});

test('ids are compared as strings, so an ObjectId is not mistaken for unknown', () => {
  const objectIdish = { toString: () => 'abc123' };
  assert.equal(shouldReloadConversations(known('abc123'), objectIdish, false), false);
});

test('a missing id is ignored rather than refetching forever', () => {
  assert.equal(shouldReloadConversations(known('a'), undefined, false), false);
  assert.equal(shouldReloadConversations(known('a'), null, false), false);
  assert.equal(shouldReloadConversations(known('a'), '', false), false);
});

test('conversationIdSet builds the set the check reads', () => {
  const set = conversationIdSet([{ _id: 'a' }, { _id: { toString: () => 'b' } }]);
  assert.equal(set.has('a'), true);
  assert.equal(set.has('b'), true);
  assert.equal(set.size, 2);
  assert.equal(shouldReloadConversations(set, 'a', false), false);
  assert.equal(shouldReloadConversations(set, 'c', false), true);
});

test('survives a missing or malformed list', () => {
  assert.equal(conversationIdSet().size, 0);
  assert.equal(conversationIdSet(null).size, 0);
  assert.equal(shouldReloadConversations(undefined, 'a', false), true);
});

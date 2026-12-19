// Keeping a chat inbox in step with `conversationUpdated` socket events.
//
// That event carries only the fields that changed (last message, timestamps,
// unread counts) -- never the conversation document itself. So when it names a
// conversation the open list has never seen, there is nothing to insert and the
// list has to be re-read from the server.
//
// Both inboxes (customer ChatScreen, vendor ChatPage) used to simply drop such
// an event, which meant a thread opened by the other side stayed invisible
// until a full page reload. The vendor side is the one that bit in practice: a
// customer's first message to a store never appeared in an inbox that was
// already open.

/**
 * Should the inbox re-read the conversation list for this event?
 *
 * @param {Set<string>} knownIds  ids the open list currently holds
 * @param {string} conversationId id named by the socket event
 * @param {boolean} alreadyReloading a reload is in flight; a burst of messages
 *   must not fire one request each
 * @returns {boolean}
 */
export const shouldReloadConversations = (knownIds, conversationId, alreadyReloading) => {
  if (alreadyReloading) return false;
  const id = conversationId === null || conversationId === undefined ? '' : String(conversationId);
  if (!id) return false;
  return !(knownIds instanceof Set ? knownIds : new Set()).has(id);
};

/** The id set the inbox keeps alongside its list, for the check above. */
export const conversationIdSet = (conversations = []) =>
  new Set((Array.isArray(conversations) ? conversations : []).map((c) => String(c?._id)));

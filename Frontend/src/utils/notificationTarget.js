/**
 * Works out where tapping a notification should take the seller.
 *
 * Notifications created before the backend started sending `data.url` have no
 * destination stored on them, and they stay in the list for weeks. Rather than
 * migrate old rows, the order id is recovered from whatever the notification
 * does carry, in order of how trustworthy it is.
 *
 * `/vendor/orders/:orderId` accepts either the human order id (ZBC-123456789)
 * or the Mongo _id, because the backend's getOrderById matches on both.
 */

// Human-readable order ids look like ZBC-123456789.
const ORDER_ID_PATTERN = /\b(ZBC-\d+)\b/i;

const asOrderPath = (id) => (id ? `/vendor/orders/${id}` : null);

export function resolveVendorNotificationTarget(notif) {
  if (!notif) return null;

  // 1. An explicit in-app destination from the server always wins. Only
  //    same-origin paths are honoured, and legacy `/chat` paths are kept in
  //    the vendor panel.
  const url = notif.data?.url;
  if (typeof url === 'string' && url.startsWith('/')) {
    if (url === '/chat' || url.startsWith('/chat?')) return `/vendor${url}`;
    return url;
  }

  // 2. A chat message: open that exact conversation when an id is present,
  //    or the chat inbox as a safe fallback so chat alerts are always clickable.
  const isChatRef = String(notif.referenceType || '').toLowerCase() === 'conversation';
  const conversationId =
    notif.data?.conversationId ||
    (isChatRef ? notif.referenceId : null);
  if (conversationId) {
    const id = typeof conversationId === 'object' ? conversationId._id : conversationId;
    if (id) return `/vendor/chat?c=${encodeURIComponent(String(id))}`;
  }
  const isChatNotif =
    isChatRef ||
    notif.data?.isChat === 'true' ||
    notif.data?.isChat === true ||
    notif.icon === 'chat' ||
    String(notif.title || '').trim().startsWith('💬');
  if (isChatNotif) return '/vendor/chat';

  // 3. The order id the server attached alongside the notification.
  if (notif.data?.orderId) return asOrderPath(notif.data.orderId);

  const isOrder =
    notif.referenceType === 'Order' ||
    String(notif.referenceType || '').toLowerCase() === 'order';

  if (isOrder) {
    // 3. Dig the printed order id out of the text — covers every row written
    //    before `data.url` existed.
    const fromText =
      notif.title?.match(ORDER_ID_PATTERN) || notif.message?.match(ORDER_ID_PATTERN);
    if (fromText) return asOrderPath(fromText[1].toUpperCase());

    // 4. Last resort: the Mongo _id of the order this notification references.
    if (notif.referenceId) {
      const refId =
        typeof notif.referenceId === 'object'
          ? notif.referenceId._id || notif.referenceId.orderId
          : notif.referenceId;
      if (refId) return asOrderPath(refId);
    }
  }

  return null;
}

export default resolveVendorNotificationTarget;

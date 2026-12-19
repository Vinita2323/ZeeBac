/**
 * Push + in-app notifications for every order status transition.
 *
 * Before this, only order placement and DELIVERED sent a push. Every step in
 * between — the store accepting, packing, a rider being assigned, the rider
 * reaching the store, the parcel going out, the order being cancelled —
 * emitted a socket event and nothing else. A socket only reaches someone whose
 * app is open on the right screen, so a store with the app in the background,
 * or a customer who had closed it, learned nothing until they looked.
 *
 * This sends the same transition to BOTH the customer and the store, each in
 * wording written for that reader, and deep-links the tap into the right
 * panel's order screen. Fire-and-forget: a push failure must never roll back
 * or fail the status change that triggered it.
 */
import User from '../models/User.js';
import Vendor from '../models/Vendor.js';
import { sendNotification } from '../services/notification.service.js';
import logger from './logger.js';

// Per-status copy. `customer` is written for the buyer, `vendor` for the shop.
// A status absent from this map sends nothing rather than a generic
// "status changed to READY_FOR_PICKUP", which tells a customer nothing.
const COPY = {
  CONFIRMED: {
    icon: 'receipt_long',
    customer: (o) => ({
      title: 'Order accepted 🎉',
      message: `${o.storeName} accepted order #${o.orderId}${
        o.estimatedPrepTime ? ` and will have it ready in about ${o.estimatedPrepTime} minutes.` : '.'
      }`,
    }),
    vendor: (o) => ({
      title: 'Order accepted',
      message: `You accepted order #${o.orderId}. Start packing to keep the pickup on time.`,
    }),
  },
  PREPARING: {
    icon: 'soup_kitchen',
    customer: (o) => ({
      title: 'Your order is being prepared 👨‍🍳',
      message: `${o.storeName} is packing order #${o.orderId}${
        o.estimatedPrepTime ? ` • ready in about ${o.estimatedPrepTime} minutes.` : '.'
      }`,
    }),
    vendor: (o) => ({
      title: 'Preparing order',
      message: `Order #${o.orderId} is marked as preparing.`,
    }),
  },
  READY_FOR_PICKUP: {
    icon: 'inventory_2',
    customer: (o) => ({
      title: 'Order packed & ready 📦',
      message:
        o.fulfillmentType === 'pickup'
          ? `Order #${o.orderId} is ready to collect at ${o.storeName}.`
          : `Order #${o.orderId} is packed and waiting for a delivery partner.`,
    }),
    vendor: (o) => ({
      title: 'Marked ready for pickup',
      message: `Order #${o.orderId} is packed. ${
        o.fulfillmentType === 'pickup' ? 'Waiting for the customer to collect.' : 'A rider will collect it shortly.'
      }`,
    }),
  },
  RIDER_ASSIGNED: {
    icon: 'sports_motorsports',
    customer: (o, x) => ({
      title: 'Delivery partner assigned 🛵',
      message: `${x.riderName || 'A delivery partner'} is heading to ${o.storeName} to collect order #${o.orderId}.`,
    }),
    vendor: (o, x) => ({
      title: 'Rider on the way to your store 🛵',
      message: `${x.riderName || 'A delivery partner'} is coming to collect order #${o.orderId}. Keep the parcel ready.`,
    }),
  },
  ARRIVED_AT_PICKUP: {
    icon: 'store',
    customer: (o, x) => ({
      title: 'Rider reached the store 📍',
      message: `${x.riderName || 'Your delivery partner'} is collecting order #${o.orderId} from ${o.storeName}.`,
    }),
    vendor: (o, x) => ({
      title: 'Rider is at your store 📍',
      message: `${x.riderName || 'The delivery partner'} has arrived for order #${o.orderId}. Share the pickup OTP to hand over.`,
    }),
  },
  OUT_FOR_DELIVERY: {
    icon: 'two_wheeler',
    customer: (o, x) => ({
      title: 'Out for delivery 🛵',
      message: `${x.riderName || 'Your delivery partner'} has picked up order #${o.orderId} and is on the way to you.`,
    }),
    vendor: (o, x) => ({
      title: 'Parcel picked up',
      message: `${x.riderName || 'The delivery partner'} collected order #${o.orderId} and is on the way to the customer.`,
    }),
  },
  ARRIVED_AT_CUSTOMER: {
    icon: 'home_pin',
    customer: (o, x) => ({
      title: 'Your rider has arrived! 🔔',
      message: `${x.riderName || 'Your delivery partner'} is at your door with order #${o.orderId}. Share your delivery OTP to collect it.`,
    }),
    vendor: (o) => ({
      title: 'Rider reached the customer',
      message: `Order #${o.orderId} is being handed over to the customer.`,
    }),
  },
  DELIVERED: {
    icon: 'check_circle',
    customer: (o) => ({
      title: 'Order delivered 🎉',
      message: `Order #${o.orderId} was delivered${
        o.totalCashbackPoints ? ` • ${o.cashbackIssued ?? o.totalCashbackPoints} Zeebac Points credited.` : '.'
      }`,
    }),
    vendor: (o) => ({
      title: 'Order delivered',
      message: `Order #${o.orderId} was completed successfully.`,
    }),
  },
  CANCELLED: {
    icon: 'cancel',
    customer: (o, x) => ({
      title: 'Order cancelled',
      message: `Order #${o.orderId} was cancelled${x.cancelledBy ? ` by ${x.cancelledBy}` : ''}${
        x.reason ? `: ${x.reason}` : '.'
      }`,
    }),
    vendor: (o, x) => ({
      title: 'Order cancelled',
      message: `Order #${o.orderId} was cancelled${x.cancelledBy ? ` by ${x.cancelledBy}` : ''}${
        x.reason ? `: ${x.reason}` : '.'
      }`,
    }),
  },
  FAILED_DELIVERY: {
    icon: 'error',
    customer: (o, x) => ({
      title: 'Delivery could not be completed',
      message: `Order #${o.orderId} could not be delivered${x.reason ? `: ${x.reason}` : '.'}`,
    }),
    vendor: (o, x) => ({
      title: 'Delivery failed — parcel returning',
      message: `Order #${o.orderId} could not be delivered${x.reason ? `: ${x.reason}` : ''}. The rider is bringing it back.`,
    }),
  },
};

/**
 * Notify the customer and the store that an order moved to `status`.
 *
 * @param {object} params
 * @param {object} params.order   The order (after the status was applied).
 * @param {string} [params.status] Defaults to order.orderStatus.
 * @param {object} [params.extra]  riderName, reason, cancelledBy — used by the copy.
 * @param {('customer'|'vendor')[]} [params.audience] Who to tell. Defaults to both.
 * @param {string} [params.skipRole] A role to leave out, e.g. the one that just
 *        performed the action and is already looking at the result on screen.
 */
export const notifyOrderStatusChange = ({ order, status, extra = {}, audience, skipRole } = {}) => {
  if (!order) return;
  const state = status || order.orderStatus;
  const copy = COPY[state];
  if (!copy) return;

  const targets = (audience || ['customer', 'vendor']).filter((r) => r !== skipRole);
  if (!targets.length) return;

  // Detached from the caller's request: a slow or failing push must not delay
  // the API response or surface as a failed status update.
  (async () => {
    const riderName = extra.riderName || order.riderDetails?.name || '';
    const ctx = { ...extra, riderName };

    for (const role of targets) {
      const build = copy[role];
      if (!build) continue;
      const recipientId = role === 'customer' ? order.customerId : order.vendorId;
      if (!recipientId) continue;

      const { title, message } = build(order, ctx);

      // Tokens are read per send so a device registered a moment ago is included.
      const Model = role === 'customer' ? User : Vendor;
      const doc = await Model.findById(recipientId).select('fcmTokens preferences').lean().catch(() => null);

      await sendNotification({
        recipientId,
        recipientType: role,
        fcmTokens: doc?.fcmTokens || [],
        type: 'system',
        title,
        message,
        icon: copy.icon || 'notifications',
        referenceId: order._id,
        referenceType: 'Order',
        // Deep-link into the panel the recipient actually uses.
        url: role === 'vendor' ? `/vendor/orders/${order.orderId}` : `/orders/${order.orderId}`,
        data: {
          orderId: String(order.orderId),
          orderStatus: String(state),
          role,
          recipientType: role,
        },
        recipientPreferences: doc?.preferences || null,
        // Order progress is transactional, not promotional: the customer is
        // waiting on these. Handover and cancellation in particular must land.
        bypassPreferences: ['ARRIVED_AT_CUSTOMER', 'DELIVERED', 'CANCELLED', 'FAILED_DELIVERY'].includes(state),
      });
    }
  })().catch((err) =>
    logger.warn(`[notifyOrderStatusChange] ${order?.orderId} → ${state}: ${err.message}`)
  );
};

export default notifyOrderStatusChange;

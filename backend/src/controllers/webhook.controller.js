import mongoose from 'mongoose';
import { verifyWebhookSignature } from '../utils/webhook.util.js';
import { debitWallet, creditWallet, assertGatewayPaymentNotProcessed, DuplicatePaymentError, InsufficientBalanceError, debitVendorCashbackCoins, isBucketedWallet } from '../utils/wallet.util.js';
import { calculateCashback } from '../utils/cashback.util.js';
import { claimFirstPurchaseReferralBonus } from '../utils/referral.util.js';
import { getVendorSubscriptionState } from '../utils/subscription.util.js';
import { extractCustomerPhoneFromUpi } from '../utils/phone.util.js';
import Transaction from '../models/Transaction.js';
import Vendor from '../models/Vendor.js';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import logger from '../utils/logger.js';
import Order from '../models/Order.js';
import PaymentWebhookEvent from '../models/PaymentWebhookEvent.js';
import UnassignedPayment from '../models/UnassignedPayment.js';
import { applyCapturedOrderPayment, applyRefundEvent } from '../utils/orderPayment.util.js';
import { sendNotification } from '../services/notification.service.js';
import { getIO } from '../socket/socket.js';
import { activateSubscriptionFromPayment, isSubscriptionOrder } from '../utils/subscriptionActivation.util.js';
import { fetchVerifiedPaymentAmount } from '../utils/razorpay.util.js';
import { syncOpenCycleWithPlan } from '../utils/orderUsage.util.js';

/**
 * Handle incoming Razorpay Webhooks.
 * Validates HMAC SHA-256 signature against RAZORPAY_WEBHOOK_SECRET.
 * Process payment.captured (async recovery / idempotency) and payment.failed events.
 * 
 * Supports:
 * 1. Vendor wallet recharge (notes.type === 'vendor_recharge')
 * 2. In-app Customer online purchase (notes.vendorZeebacId && notes.customerId)
 * 3. Direct counter QR UPI scans (PhonePe, Paytm, Google Pay, BHIM):
 *    - Extracts customer phone from payment.contact or payment.vpa
 *    - If customer registered: auto-credits cashback to Zeebac wallet & sends notification
 *    - If customer not registered: logs payment for vendor with ₹0 cashback without debiting vendor
 */
export const handleRazorpayWebhook = async (req, res) => {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;

    // 1. Verify HMAC Signature
    const rawBody = req.rawBody || JSON.stringify(req.body);
    const isValid = verifyWebhookSignature(rawBody, signature, webhookSecret);

    if (!isValid) {
      logger.warn('[Razorpay Webhook] Rejected payload due to invalid signature');
      return res.status(400).json({ success: false, message: 'Invalid webhook signature' });
    }

    const { event, payload } = req.body || {};
    logger.info(`[Razorpay Webhook] Received event: ${event}`);

    // ── Centralized cart orders (admin Razorpay account) ──
    const orderEventResult = await handleCustomerOrderEvent(req, event, payload);
    if (orderEventResult) return res.status(orderEventResult.status).json(orderEventResult.body);

    // ── Vendor subscription purchases ──
    // Without this a vendor who paid and then closed the app before the
    // in-app callback fired stayed on "Subscription Required" despite the
    // money having left their account.
    const subscriptionEventResult = await handleSubscriptionEvent(req, event, payload);
    if (subscriptionEventResult) return res.status(subscriptionEventResult.status).json(subscriptionEventResult.body);

    // 2. Handle payment.captured
    if (event === 'payment.captured' || event === 'order.paid') {
      const payment = payload?.payment?.entity || payload?.order?.entity;
      if (!payment) {
        return res.status(400).json({ success: false, message: 'Missing payment entity in payload' });
      }

      const paymentId = payment.id || payment.payment_id;
      const orderId = payment.order_id || payment.id;
      const verifiedAmount = (payment.amount || 0) / 100; // paise to rupees

      const notes = payment.notes || {};
      const paymentMethod = notes.paymentMethod || 'UPI';
      const utr = payment.acquirer_data?.rrn || payment.acquirer_data?.upi_transaction_id || payment.acquirer_data?.bank_transaction_id || notes.utr || null;

      if (!paymentId) {
        return res.status(400).json({ success: false, message: 'Missing payment ID' });
      }

      // Check if this payment is for vendor/customer wallet top-up vs customer purchase
      const isVendorRecharge = notes.type === 'vendor_recharge' || notes.purpose === 'vendor_wallet_recharge';
      const isCustomerRecharge = notes.type === 'customer_wallet_recharge' || notes.type === 'customer_recharge' || notes.purpose === 'customer_wallet_recharge';

      const session = await mongoose.startSession();
      let notificationsToSend = [];
      let socketEventsToEmit = [];
      let result = null;

      try {
        await session.withTransaction(async () => {
          // Idempotency check: Throws DuplicatePaymentError if already processed by client or previous webhook
          await assertGatewayPaymentNotProcessed(session, paymentId);

          if (isVendorRecharge && notes.vendorId) {
            // Vendor wallet recharge
            const vendor = await Vendor.findById(notes.vendorId).session(session);
            if (!vendor) throw new Error(`Vendor ${notes.vendorId} not found`);

            const creditedWallet = await creditWallet({
              session,
              ownerId: vendor._id,
              ownerType: 'Vendor',
              ownerZeebacId: vendor.zeebacId,
              amount: verifiedAmount,
              category: 'cashin',
              description: `Vendor wallet recharge via Razorpay (Webhook ${paymentId})`,
              gateway: { gatewayName: 'Razorpay', gatewayOrderId: orderId, gatewayPaymentId: paymentId },
            });
            // Legacy (unmigrated) wallets: count Razorpay top-ups as purchased coins too.
            if (!isBucketedWallet(creditedWallet)) {
              await Wallet.updateOne({ _id: creditedWallet._id }, { $inc: { purchasedPoints: verifiedAmount } }, { session });
            }

            result = { type: 'vendor_recharge', walletBalance: creditedWallet.balance };
          } else if (isCustomerRecharge && notes.customerId) {
            // Customer wallet recharge
            const customer = await User.findById(notes.customerId).session(session);
            if (!customer) throw new Error(`Customer ${notes.customerId} not found`);

            const creditedWallet = await creditWallet({
              session,
              ownerId: customer._id,
              ownerType: 'User',
              ownerZeebacId: customer.zeebacId,
              amount: verifiedAmount,
              category: 'recharge',
              description: `Customer wallet recharge via Razorpay (Webhook ${paymentId})`,
              gateway: { gatewayName: 'Razorpay', gatewayOrderId: orderId, gatewayPaymentId: paymentId },
            });

            result = { type: 'customer_recharge', walletBalance: creditedWallet.balance };
          } else {
            // Customer Purchase (In-App or Counter QR Scan via PhonePe / Paytm / GPay)
            // Store ID from our own notes, the UPI reference, or the description. Store IDs
            // look like "ZBV3429" or "ZBV-3429", so the dash is optional.
            const targetZeebacId = notes.vendorZeebacId || notes.tr || (payment.description && payment.description.match(/\bZBV-?[A-Z0-9_]+\b/i)?.[0]);

            let vendor = null;
            if (targetZeebacId) {
              vendor = await Vendor.findOne({ status: 'Verified', zeebacId: targetZeebacId.toUpperCase() }).session(session);
            }
            if (!vendor && notes.vendorId && mongoose.Types.ObjectId.isValid(notes.vendorId)) {
              vendor = await Vendor.findOne({ status: 'Verified', _id: notes.vendorId }).session(session);
            }
            // NOTE: payment.vpa is the PAYER's UPI ID, so it must never be used to pick the
            // receiving store (that would credit a vendor who merely paid ZeeBac something).

            if (!vendor) {
              // Money reached ZeeBac's account but no store could be identified (e.g. an old
              // standee that pointed at the platform account). Record it for admin settlement.
              logger.warn(`[Razorpay Webhook] Payment ${paymentId} captured without matching verified vendor — recorded for settlement`);
              await UnassignedPayment.updateOne(
                { gatewayPaymentId: paymentId },
                {
                  $setOnInsert: {
                    gatewayPaymentId: paymentId,
                    gatewayOrderId: orderId,
                    amount: verifiedAmount,
                    payerVpa: payment.vpa || null,
                    payerContact: payment.contact || null,
                    description: payment.description || null,
                    notes,
                    utr,
                  },
                },
                { upsert: true, session }
              );
              result = { type: 'unassigned_payment', paymentId };
              return;
            }

            // The customer paid into ZeeBac's account on this store's behalf, so the store is
            // credited the full amount as withdrawable cash. This credit carries the gateway
            // payment id, whose unique index also blocks any second processing of the payment.
            await creditWallet({
              session,
              ownerId: vendor._id,
              ownerType: 'Vendor',
              ownerZeebacId: vendor.zeebacId,
              amount: verifiedAmount,
              category: 'payment_received',
              description: `Counter payment received via Razorpay (${paymentId})`,
              gateway: { gatewayName: 'Razorpay', gatewayOrderId: orderId, gatewayPaymentId: paymentId },
            });

            // Customer Identification:
            // 1. Direct customerId in notes (in-app flow)
            // 2. Extracted phone from payment.contact or payment.vpa (PhonePe, Paytm, GPay)
            let customer = null;
            const extractedPhone = extractCustomerPhoneFromUpi(payment);

            if (notes.customerId && mongoose.Types.ObjectId.isValid(notes.customerId)) {
              customer = await User.findById(notes.customerId).session(session);
            } else if (extractedPhone) {
              customer = await User.findOne({ phone: extractedPhone, role: 'customer' }).session(session);
            }

            const validPaymentMethods = ['UPI', 'Cash', 'Credit Card', 'Debit Card', 'Wallet', 'Other', 'Cash (POS Bill Scan)'];
            const safePaymentMethod = validPaymentMethods.includes(paymentMethod) ? paymentMethod : 'UPI';
            const transactionId = `TX-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;

            if (customer) {
              // -------------------------------------------------------------
              // CASE 1: Customer IS REGISTERED in ZeeBac -> Automatic Cashback
              // -------------------------------------------------------------
              const vendorWallet = await Wallet.findOne({ ownerId: vendor._id, ownerType: 'Vendor' }).session(session);
              const vendorBalance = vendorWallet ? (vendorWallet.balance || 0) : 0;
              const subState = getVendorSubscriptionState(vendor, vendorBalance);
              const cashbackRate = vendor.cashbackRate || 0;
              let cashbackAmount = calculateCashback(verifiedAmount, cashbackRate);
              let canGiveCashback = !subState.cashbackBlocked && cashbackAmount > 0;

              if (canGiveCashback) {
                // Fund cashback from the store's coins (earned, then purchased); stops at zero coins.
                const funded = await debitVendorCashbackCoins({
                  session,
                  vendorId: vendor._id,
                  ownerZeebacId: vendor.zeebacId,
                  amount: cashbackAmount,
                  category: 'cashback',
                  description: `Cashback paid to customer ${customer.name || customer.phone} (Webhook ${paymentId})`,
                });
                cashbackAmount = funded.amount;
                canGiveCashback = cashbackAmount > 0;
              }

              if (canGiveCashback) {

                // Credit customer wallet with cashback
                await creditWallet({
                  session,
                  ownerId: customer._id,
                  ownerType: 'User',
                  ownerZeebacId: customer.zeebacId,
                  amount: cashbackAmount,
                  category: 'cashback',
                  description: `Cashback earned at ${vendor.storeName} (Webhook ${paymentId})`,
                });

                // Create Approved Transaction
                const [txn] = await Transaction.create([{
                  transactionId,
                  customerId: customer._id,
                  customerZeebacId: customer.zeebacId,
                  customerPhone: customer.phone,
                  customerName: customer.name,
                  vendorId: vendor._id,
                  vendorZeebacId: vendor.zeebacId,
                  vendorName: vendor.storeName,
                  vendorCategory: vendor.category,
                  amount: verifiedAmount,
                  cashbackPercent: cashbackRate,
                  cashbackAmount,
                  type: 'qr_cashback',
                  initiatedBy: 'customer',
                  source: 'upi_qr_scan',
                  status: 'Approved',
                  paymentMethod: safePaymentMethod,
                  gateway: { gatewayName: 'Razorpay', gatewayOrderId: orderId, gatewayPaymentId: paymentId, utr },
                }], { session });

                // Trigger referral first purchase bonus
                await claimFirstPurchaseReferralBonus({ session, customer });

                // Queue Customer Notification
                notificationsToSend.push({
                  recipientId: customer._id,
                  recipientType: 'customer',
                  fcmTokens: customer.fcmTokens || [],
                  type: 'credit',
                  title: 'Cashback Received! 💸',
                  message: `You received ₹${cashbackAmount} cashback from ${vendor.storeName}!`,
                  icon: 'account_balance_wallet',
                  referenceId: txn._id,
                  referenceType: 'transaction',
                });

                // Queue Vendor Notification
                notificationsToSend.push({
                  recipientId: vendor._id,
                  recipientType: 'vendor',
                  fcmTokens: vendor.fcmTokens || [],
                  type: 'credit',
                  title: 'Payment Received',
                  message: `₹${verifiedAmount} payment received via UPI from ${customer.name || customer.phone}. ₹${cashbackAmount} cashback given.`,
                  icon: 'payments',
                  referenceId: txn._id,
                  referenceType: 'transaction',
                });

                // Queue Real-time Socket Event
                socketEventsToEmit.push({
                  room: `user_${customer._id}`,
                  event: 'wallet_updated',
                  data: {
                    balanceCredit: cashbackAmount,
                    message: `You received ₹${cashbackAmount} cashback from ${vendor.storeName}!`,
                    transactionId,
                  },
                });

                result = {
                  type: 'customer_purchase',
                  registered: true,
                  transactionId,
                  cashbackAmount,
                  customerPhone: customer.phone,
                };
              } else {
                // Customer registered, but cashback blocked (vendor wallet 0 or subscription expired)
                logger.warn(`[Razorpay Webhook] Cashback blocked for payment ${paymentId}: ${subState.cashbackBlockedReason || 'insufficient balance'}`);

                const [txn] = await Transaction.create([{
                  transactionId,
                  customerId: customer._id,
                  customerZeebacId: customer.zeebacId,
                  customerPhone: customer.phone,
                  customerName: customer.name,
                  vendorId: vendor._id,
                  vendorZeebacId: vendor.zeebacId,
                  vendorName: vendor.storeName,
                  vendorCategory: vendor.category,
                  amount: verifiedAmount,
                  cashbackPercent: 0,
                  cashbackAmount: 0,
                  type: 'qr_cashback',
                  initiatedBy: 'customer',
                  source: 'upi_qr_scan',
                  status: 'Approved',
                  flagReason: subState.cashbackBlockedReason || 'Cashback blocked due to vendor subscription or balance',
                  paymentMethod: safePaymentMethod,
                  gateway: { gatewayName: 'Razorpay', gatewayOrderId: orderId, gatewayPaymentId: paymentId, utr },
                }], { session });

                notificationsToSend.push({
                  recipientId: vendor._id,
                  recipientType: 'vendor',
                  fcmTokens: vendor.fcmTokens || [],
                  type: 'system',
                  title: 'Cashback Blocked',
                  message: `₹${verifiedAmount} payment received from ${customer.phone}, but cashback was blocked: ${subState.cashbackBlockedReason || 'Insufficient balance'}. Please recharge your wallet.`,
                  icon: 'warning',
                  referenceId: txn._id,
                  referenceType: 'transaction',
                });

                result = {
                  type: 'customer_purchase',
                  registered: true,
                  transactionId,
                  cashbackAmount: 0,
                  reason: subState.cashbackBlockedReason,
                };
              }
            } else {
              // -------------------------------------------------------------
              // CASE 2: Customer NOT REGISTERED in ZeeBac
              // Payment goes to vendor, but NO cashback credited or debited
              // -------------------------------------------------------------
              logger.info(`[Razorpay Webhook] Payment from unregistered customer (${extractedPhone || 'unknown'}) to vendor ${vendor.zeebacId}`);

              const guestPhone = extractedPhone || 'Guest';
              const guestName = extractedPhone ? `Guest (${extractedPhone})` : 'Guest Customer (Unregistered)';

              const [txn] = await Transaction.create([{
                transactionId,
                customerId: null,
                customerZeebacId: null,
                customerPhone: guestPhone,
                customerName: guestName,
                vendorId: vendor._id,
                vendorZeebacId: vendor.zeebacId,
                vendorName: vendor.storeName,
                vendorCategory: vendor.category,
                amount: verifiedAmount,
                cashbackPercent: 0,
                cashbackAmount: 0,
                type: 'qr_cashback',
                initiatedBy: 'customer',
                source: 'upi_qr_scan',
                status: 'Approved',
                paymentMethod: safePaymentMethod,
                gateway: { gatewayName: 'Razorpay', gatewayOrderId: orderId, gatewayPaymentId: paymentId, utr },
              }], { session });

              // Notify vendor of payment from unregistered customer
              notificationsToSend.push({
                recipientId: vendor._id,
                recipientType: 'vendor',
                fcmTokens: vendor.fcmTokens || [],
                type: 'credit',
                title: 'Payment Received (Unregistered Customer)',
                message: `₹${verifiedAmount} payment received via UPI from unregistered customer (${guestPhone}). No cashback debited.`,
                icon: 'payments',
                referenceId: txn._id,
                referenceType: 'transaction',
              });

              result = {
                type: 'customer_purchase',
                registered: false,
                transactionId,
                cashbackAmount: 0,
                customerPhone: guestPhone,
              };
            }
          }
        });

        // 3. Post-Transaction Notification & Socket Broadcasts
        for (const notif of notificationsToSend) {
          try {
            await sendNotification(notif);
          } catch (err) {
            logger.error(`[Razorpay Webhook] Notification failed: ${err.message}`);
          }
        }

        try {
          const io = getIO();
          for (const ev of socketEventsToEmit) {
            io.to(ev.room).emit(ev.event, ev.data);
          }
        } catch {
          // Socket.io might not be initialized in certain environments (e.g. testing)
        }

        logger.info(`[Razorpay Webhook] Successfully processed payment ${paymentId}`);
        return res.status(200).json({ success: true, message: 'Webhook payment processed successfully', data: result });
      } catch (err) {
        if (err instanceof DuplicatePaymentError) {
          logger.info(`[Razorpay Webhook] Idempotent skip for payment ${paymentId}: ${err.message}`);
          return res.status(200).json({ success: true, message: 'Payment already processed', status: 'already_processed' });
        }
        if (err instanceof InsufficientBalanceError) {
          logger.error(`[Razorpay Webhook] Insufficient vendor balance for payment ${paymentId}: ${err.message}`);
          return res.status(400).json({ success: false, message: err.message });
        }
        throw err;
      } finally {
        session.endSession();
      }
    }

    // 4. Handle payment.failed
    if (event === 'payment.failed') {
      const payment = payload?.payment?.entity;
      logger.warn(`[Razorpay Webhook] Payment failed: ID ${payment?.id}, Reason: ${payment?.error_description}`);
      return res.status(200).json({ success: true, message: 'Payment failure logged' });
    }

    // Unhandled event types return 200 to acknowledge receipt
    return res.status(200).json({ success: true, message: `Event ${event} received` });
  } catch (error) {
    logger.error(`[Razorpay Webhook] Error: ${error.message}`);
    return res.status(500).json({ success: false, message: 'Server Error processing webhook', error: error.message });
  }
};

// Returns null if the event isn't about a vendor subscription purchase,
// otherwise { status, body }.
//
// Two layers of de-duplication, because Razorpay retries deliveries and the
// in-app callback may also be running at the same moment:
//   - PaymentWebhookEvent makes each delivered event id process once;
//   - activateSubscriptionFromPayment is itself idempotent, so even a replay
//     that gets past the first layer cannot grant a second plan.
const handleSubscriptionEvent = async (req, event, payload) => {
  if (!['payment.captured', 'order.paid'].includes(event)) return null;

  const payment = payload?.payment?.entity || payload?.order?.entity;
  const orderId = payment?.order_id || payment?.id;
  const paymentId = payment?.id || payment?.payment_id;
  if (!orderId || !paymentId) return null;

  if (!(await isSubscriptionOrder(orderId))) return null;

  const eventId = req.headers['x-razorpay-event-id'] || `${event}:${paymentId}`;
  try {
    await PaymentWebhookEvent.create({ eventId, event, entityId: paymentId });
  } catch (err) {
    if (err.code !== 11000) throw err;
    const prev = await PaymentWebhookEvent.findOne({ eventId });
    if (prev?.status === 'PROCESSED') {
      return { status: 200, body: { success: true, status: 'already_processed' } };
    }
    // PROCESSING/FAILED: a previous attempt didn't finish → retry; the
    // activation below is idempotent, so this is safe.
  }

  try {
    // Never trust the webhook body's amount — read the captured amount back
    // from Razorpay, the same as the in-app callback does.
    let verifiedAmount;
    try {
      verifiedAmount = await fetchVerifiedPaymentAmount(paymentId);
    } catch {
      // Not captured (yet), or the fetch failed: fall back to the signed
      // payload's amount only when the event itself says it was captured.
      if (event !== 'payment.captured' && event !== 'order.paid') throw new Error('Payment not captured');
      verifiedAmount = (payment.amount || 0) / 100;
    }

    const outcome = await activateSubscriptionFromPayment({
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      verifiedAmount,
      source: 'WEBHOOK',
    });

    if (outcome.reason) {
      logger.warn(`[Razorpay Webhook] Subscription ${paymentId} not applied: ${outcome.reason}`);
      await PaymentWebhookEvent.updateOne(
        { eventId },
        { $set: { status: 'PROCESSED', processedAt: new Date(), error: outcome.reason } }
      );
      return { status: 200, body: { success: true, message: `Subscription event acknowledged (${outcome.reason})` } };
    }

    if (!outcome.duplicate && outcome.applied?.mode === 'ACTIVATED') {
      await syncOpenCycleWithPlan(outcome.vendor).catch((e) =>
        logger.warn(`[subscription] cycle sync failed: ${e.message}`)
      );
    }

    if (!outcome.duplicate && outcome.vendor) {
      // Tell the dashboard to re-read its status so the store flips to Live
      // without the vendor reloading.
      sendNotification({
        recipientId: outcome.vendor._id,
        recipientType: 'vendor',
        type: 'subscription',
        title: 'Subscription active',
        message: `Your ${outcome.planInfo?.planType || ''} plan is active. Your store is now live.`.replace(/\s+/g, ' ').trim(),
      }).catch(() => {});
    }

    await PaymentWebhookEvent.updateOne(
      { eventId },
      { $set: { status: 'PROCESSED', processedAt: new Date() } }
    );

    return {
      status: 200,
      body: {
        success: true,
        message: outcome.duplicate ? 'Subscription payment already processed' : 'Subscription activated',
        data: { applied: !outcome.duplicate, mode: outcome.applied?.mode || null },
      },
    };
  } catch (err) {
    await PaymentWebhookEvent.updateOne({ eventId }, { $set: { status: 'FAILED', error: err.message } }).catch(() => {});
    logger.error(`[Razorpay Webhook] Subscription event ${event} failed: ${err.message}`);
    // 500 → Razorpay retries the delivery
    return { status: 500, body: { success: false, message: 'Subscription event processing failed' } };
  }
};

// Returns null if the event isn't about a customer cart order (falls through to
// the legacy wallet / QR handlers), otherwise { status, body }.
const handleCustomerOrderEvent = async (req, event, payload) => {
  const payment = payload?.payment?.entity;
  const refund = payload?.refund?.entity;
  let isOrderEvent = false;
  if (['payment.captured', 'order.paid', 'payment.failed', 'payment.authorized'].includes(event) && payment?.order_id) {
    isOrderEvent = Boolean(await Order.exists({ 'razorpay.orderId': payment.order_id }));
  } else if (['refund.processed', 'refund.failed', 'refund.created'].includes(event) && refund?.payment_id) {
    isOrderEvent = Boolean(await Order.exists({ 'razorpay.paymentId': refund.payment_id }));
  }
  if (!isOrderEvent) return null;

  // Event-level de-duplication (Razorpay retries deliveries).
  const eventId = req.headers['x-razorpay-event-id'] || `${event}:${payment?.id || refund?.id}`;
  try {
    await PaymentWebhookEvent.create({ eventId, event, entityId: payment?.id || refund?.id });
  } catch (err) {
    if (err.code !== 11000) throw err;
    const prev = await PaymentWebhookEvent.findOne({ eventId });
    if (prev?.status === 'PROCESSED') {
      return { status: 200, body: { success: true, status: 'already_processed' } };
    }
    // PROCESSING/FAILED: a previous attempt didn't finish → process again (handlers are idempotent).
  }

  try {
    let result;
    if (event === 'payment.captured' || event === 'order.paid') {
      result = await applyCapturedOrderPayment({ payment, via: 'WEBHOOK' });
    } else if (event === 'payment.failed') {
      await Order.updateOne(
        { 'razorpay.orderId': payment.order_id, 'razorpay.status': { $ne: 'CAPTURED' } },
        { $set: { 'razorpay.failureReason': payment.error_description || 'Payment failed' } }
      );
      result = { applied: true };
    } else if (event === 'refund.processed' || event === 'refund.failed') {
      result = await applyRefundEvent({ refund, event });
    } else {
      result = { applied: false, reason: 'acknowledged' };
    }
    await PaymentWebhookEvent.updateOne({ eventId }, { $set: { status: 'PROCESSED', processedAt: new Date(), error: result?.reason } });
    return { status: 200, body: { success: true, message: `Order event ${event} processed`, data: { applied: Boolean(result?.applied), reason: result?.reason } } };
  } catch (err) {
    await PaymentWebhookEvent.updateOne({ eventId }, { $set: { status: 'FAILED', error: err.message } }).catch(() => {});
    logger.error(`[Razorpay Webhook] Order event ${event} failed: ${err.message}`);
    // 500 → Razorpay retries the delivery
    return { status: 500, body: { success: false, message: 'Order event processing failed' } };
  }
};

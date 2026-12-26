import Order from '../models/Order.js';

const num = (path) => ({ $ifNull: [path, 0] });

/**
 * Completed sales, one row per sale: approved counter (POS) sales
 * from Transactions plus delivered online orders from Orders. Run it on the
 * Transaction model and append further stages.
 *
 * An online order counts on the day it was delivered, for what the store sold:
 * item value + packaging, less any units returned. Delivery fee, platform fee,
 * GST added on top and tips are not the store's sale, so they are left out.
 *
 * `scope` narrows both sources, e.g. to one store.
 *
 * Row: { saleId, amount, cashbackAmount, customerId, customerName,
 *        customerPhone, vendorName, paymentMethod, isCash, txDate, isOnlineOrder }
 */
const salesPipeline = (scope) => [
  { $match: { ...scope, status: 'Approved' } },
  {
    $project: {
      saleId: '$transactionId',
      amount: 1,
      cashbackAmount: 1,
      customerId: 1,
      customerName: 1,
      customerPhone: 1,
      vendorName: 1,
      paymentMethod: { $ifNull: ['$paymentMethod', 'Cash'] },
      isCash: { $regexMatch: { input: { $ifNull: ['$paymentMethod', 'Cash'] }, regex: 'cash', options: 'i' } },
      txDate: { $ifNull: ['$timestamp', '$createdAt'] },
      isOnlineOrder: { $literal: false },
    },
  },
  {
    $unionWith: {
      coll: Order.collection.name,
      pipeline: [
        { $match: { ...scope, orderStatus: 'DELIVERED', paymentStatus: { $nin: ['REFUNDED', 'FAILED'] } } },
        {
          $set: {
            returnedValue: {
              $sum: {
                $map: {
                  input: { $ifNull: ['$items', []] },
                  as: 'i',
                  in: { $multiply: [num('$$i.price'), num('$$i.returnedQuantity')] },
                },
              },
            },
            returnedCashback: {
              $sum: {
                $map: {
                  input: { $ifNull: ['$items', []] },
                  as: 'i',
                  in: {
                    $cond: [
                      { $gt: [num('$$i.quantity'), 0] },
                      { $multiply: [num('$$i.cashbackPoints'), { $divide: [num('$$i.returnedQuantity'), '$$i.quantity'] }] },
                      0,
                    ],
                  },
                },
              },
            },
            promisedCashback: num('$totalCashbackPoints'),
            // What the store really funded; older orders did not record it.
            givenCashback: { $ifNull: ['$cashbackIssued', { $cond: ['$cashbackSettled', num('$totalCashbackPoints'), 0] }] },
            // A store pickup may be paid at the counter in another way than chosen at checkout.
            paidBy: {
              $switch: {
                branches: [
                  { case: { $eq: ['$storeBill.paidVia', 'CASH'] }, then: 'CASH' },
                  { case: { $eq: ['$storeBill.paidVia', 'UPI'] }, then: 'UPI' },
                ],
                default: '$paymentMethod',
              },
            },
          },
        },
        {
          $project: {
            saleId: '$orderId',
            amount: { $round: [{ $subtract: [{ $add: [num('$itemTotal'), num('$packagingCharge')] }, '$returnedValue'] }, 2] },
            cashbackAmount: {
              $round: [
                {
                  $cond: [
                    { $gt: ['$promisedCashback', 0] },
                    {
                      $max: [
                        0,
                        { $multiply: ['$givenCashback', { $subtract: [1, { $divide: ['$returnedCashback', '$promisedCashback'] }] }] },
                      ],
                    },
                    '$givenCashback',
                  ],
                },
                2,
              ],
            },
            customerId: 1,
            customerName: 1,
            customerPhone: 1,
            vendorName: '$storeName',
            paymentMethod: '$paidBy',
            isCash: { $eq: ['$paidBy', 'CASH'] },
            txDate: { $ifNull: ['$riderDetails.deliveredAt', { $ifNull: ['$settledAt', '$createdAt'] }] },
            isOnlineOrder: { $literal: true },
          },
        },
        // Everything on the order came back: no sale left.
        { $match: { amount: { $gt: 0 } } },
      ],
    },
  },
];

/** One store's sales. */
export const vendorSalesPipeline = (vendorId) => salesPipeline({ vendorId });

/** Every store's sales, for the admin dashboard. */
export const platformSalesPipeline = () => salesPipeline({});

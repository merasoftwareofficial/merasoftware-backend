const transactionModel = require("../models/transactionModel");

// SINGLE SOURCE OF TRUTH for "how much money has this order actually received".
//
// Before this helper, that number was maintained by hand in nine different places
// (order creation, wallet-instant pay, approval, rejection, service-cycle settlement, …),
// each doing its own `+=` / `-=` / clamp. Any code path that threw halfway through left
// order.paidAmount and invoice.amountPaid disagreeing with the transactions that are the
// real record of money — which is exactly how a service order ended up with a PAID invoice
// and a still-PENDING payment, unapprovable forever.
//
// The rule, verified against the live data:
//   - Only `completed` transactions count. `pending` money has not arrived — a pending
//     payment must never make an invoice look settled.
//   - `refund` subtracts (a reversed payment is money given back).
//   - `deposit` never counts: it is a wallet recharge, not order money. Confirmed in data —
//     all 15 deposits carry orderId: null.
//   - `renewal` never counts toward the ORDER total: it is recurring money for a later
//     billing cycle, not payment of the order's own price. Confirmed in data — 15 renewal
//     transactions sit on one plan order whose price is a fraction of their sum, so counting
//     them would report that order as massively overpaid. Renewals are tracked per cycle by
//     serviceCycleSettlement.js / the invoice they settle, not by the order's paidAmount.
//
// Everything else (`payment`, whatever the payment method) is money against the order.

const COUNTED_TYPES = new Set(["payment"]);

// Sums an already-loaded list of transactions. Kept separate so callers that have the
// transactions in hand (or a session-bound read) never need a second query.
const sumReceivedFromTransactions = (transactions = []) =>
  transactions.reduce((total, transaction) => {
    if (transaction?.status !== "completed") return total;
    const amount = Number(transaction.amount || 0);
    if (transaction.type === "refund") return total - amount;
    if (!COUNTED_TYPES.has(transaction.type)) return total;
    return total + amount;
  }, 0);

// How much of this order's own price has actually been received.
const getOrderAmountReceived = async (orderId, { session = null } = {}) => {
  if (!orderId) return 0;
  const query = transactionModel.find({ orderId }).select("amount status type").lean();
  if (session) query.session(session);
  return sumReceivedFromTransactions(await query);
};

// How much has actually been received against ONE invoice. Used where an order carries
// several payable invoices (installments, service cycles) and each must settle on its own
// money rather than the order's running total.
const getInvoiceAmountReceived = async (invoiceId, { session = null } = {}) => {
  if (!invoiceId) return 0;
  const query = transactionModel.find({ invoiceId }).select("amount status type").lean();
  if (session) query.session(session);
  return sumReceivedFromTransactions(await query);
};

// Derives an invoice's status from its money — never hardcoded. Same rule
// markProjectInvoicePaid() already applies, exposed here so every caller derives it
// identically instead of re-implementing the comparison.
const deriveInvoiceStatus = (amountPaid, amount) => {
  const paid = Number(amountPaid || 0);
  const total = Number(amount || 0);
  if (paid >= total && total > 0) return "paid";
  return paid > 0 ? "partially_paid" : "unpaid";
};

// The order's own price, matching the expression helpers/orderRefundService.js,
// helpers/paymentRecording.js and helpers/projectFinalInvoice.js all use. remainingAmount must be
// derived the same way its other writers derive it.
const getOrderTotal = (order) =>
  Number(order?.totalAmount || order?.totalPrice || order?.price || 0);

// Refund money that left the business but left NO transaction behind.
//
// orderRefundService.js pays a refund out per leg: a wallet leg is credited by the server and
// gets a transaction row, while any other method is money the admin sent outside this system —
// "Recorded, not moved" — stored in order.refunds[] with the admin's reference and deliberately
// no transaction. sumReceivedFromTransactions() therefore cannot see external legs, and an order
// refunded that way legitimately derives HIGHER than it should. Subtracting them here is what
// makes a derived paidAmount safe to write on a refunded order.
const externalRefundTotal = (order) =>
  (Array.isArray(order?.refunds) ? order.refunds : []).reduce(
    (total, leg) => (leg && leg.method !== "wallet" ? total + Number(leg.amount || 0) : total),
    0
  );

// Whether an order's paidAmount may be DERIVED from its transactions at all.
//
// Service-plan orders are excluded, and not as a precaution: helpers/serviceCycleSettlement.js
// uses paidAmount to mean "what the CURRENT billing cycle was paid", assigning it from that
// cycle's invoice. The order-level rule here means something different — "what this order's own
// price has received" — and deliberately ignores `renewal` transactions, so deriving a service
// order's paidAmount would report a long-running plan as barely paid. The two meanings cannot
// share one writer; services keep their own.
const canDeriveOrderPaidAmount = (order) => Boolean(order) && !order.isServicePlan;

// SETS an order's paidAmount/remainingAmount from the money it has actually received, replacing
// the hand-maintained `+=` / `-=` / clamp arithmetic that each payment path carries its own copy
// of. Derived, never accumulated: calling it twice for the same payment produces the same answer,
// where `+= amount` counts that payment twice.
//
// Mutates and returns the order WITHOUT saving — the caller decides when to persist, so this can
// run inside an existing save (and, later, an existing session) rather than forcing a second write.
//
// Returns null and touches nothing when the order is one this rule does not own (see
// canDeriveOrderPaidAmount). Callers must treat null as "not handled here", never as zero.
const setOrderPaidAmount = async (order, { session = null } = {}) => {
  if (!canDeriveOrderPaidAmount(order)) return null;

  const received = await getOrderAmountReceived(order._id, { session });
  const total = getOrderTotal(order);

  // Clamped to the order's own price for the same reason the paths this replaces clamp: an
  // overpayment is not a larger obligation, and remainingAmount must never go negative.
  const paid = Math.max(0, Math.min(received - externalRefundTotal(order), total || received));

  order.paidAmount = paid;
  order.remainingAmount = Math.max(0, total - paid);
  if (order.projectDeactivated && order.remainingAmount <= 0) {
    order.projectDeactivated = false;
    order.projectDeactivatedAt = null;
  }
  return order;
};

module.exports = {
  sumReceivedFromTransactions,
  getOrderAmountReceived,
  getInvoiceAmountReceived,
  deriveInvoiceStatus,
  getOrderTotal,
  externalRefundTotal,
  canDeriveOrderPaidAmount,
  setOrderPaidAmount,
};

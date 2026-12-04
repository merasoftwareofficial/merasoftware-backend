const invoiceModel = require("../models/invoiceModel");
const transactionModel = require("../models/transactionModel");
const generateInvoiceNumber = require("./generateInvoiceNumber");
const { getOrderDisplayName } = require("./orderPresentation");
// Payment SSOT — what has actually been received is derived from completed transactions.
const { getInvoiceAmountReceived, deriveInvoiceStatus } = require("./orderPaymentTotals");
const { preparePaymentEvidence } = require("./paymentEvidence");

const getOrderTotal = (order) =>
  Number(order?.totalAmount || order?.totalPrice || order?.price || 0);

// Invoice line items derived from an order's own orderItems snapshot, so the invoice mirrors
// exactly what the customer ordered (base + each feature). Shared SSOT — used by every path that
// creates a project invoice on demand (approveProjectOrder.js, walletPayInstant.js's due-based
// installment invoice creation, doc 52 Phase 3).
//
// When the agreed price is below what the items add up to (an admin discount, a website offer,
// or a free project), the difference is shown as its own negative "Discount" line — so the items
// always add up to the order's price instead of an unexplained gap between items and total.
const buildLineItemsFromOrder = (order) => {
  const agreement = order?.projectSnapshot?.salesAgreement;
  if (agreement?.version === 1 || agreement?.version === 2) {
    const items = [{ name: agreement.package?.name || agreement.offer?.title || 'Project scope', price: Number(agreement.regularPrice) }];
    if (agreement.offerDiscount > 0) items.push({ name: `Offer benefit (${agreement.offer?.title || 'Offer'})`, price: -Number(agreement.offerDiscount) });
    for (const extra of agreement.extras || []) items.push({ name: `${extra.name}${extra.quantity > 1 ? ` × ${extra.quantity}` : ''}`, price: Number(extra.price) });
    // v1 stored a discount-only adminDiscount; v2 stores a signed priceAdjustment with a client-facing label.
    if (agreement.adminDiscount > 0) items.push({ name: `Additional admin discount: ${agreement.discountReason}`, price: -Number(agreement.adminDiscount) });
    if (agreement.priceAdjustment) items.push({ name: agreement.adjustmentLabel, price: Number(agreement.priceAdjustment) });
    return items;
  }
  if (Array.isArray(order?.orderItems) && order.orderItems.length > 0) {
    const items = order.orderItems.map((item) => ({
      name: item.name,
      price: Number(item.finalPrice ?? item.originalPrice ?? 0),
    }));
    const itemsTotal = items.reduce((sum, item) => sum + item.price, 0);
    const discount = Math.round((itemsTotal - getOrderTotal(order)) * 100) / 100;
    if (discount > 0) {
      const offerTitle = order?.projectSnapshot?.offer?.title;
      items.push({ name: offerTitle ? `Discount (${offerTitle})` : "Discount", price: -discount });
    }
    if (discount < 0) items.push({ name: 'Agreed price adjustment', price: -discount });
    return items;
  }
  return [{ name: getOrderDisplayName(order, "Project"), price: getOrderTotal(order) }];
};

// Shared payment-recording SSOT for admin-created / admin-approved custom projects.
//
// Extracted verbatim from adminCreateProjectOrder.js so the create-project flow and the
// project-approval flow record payment through the exact same logic (one transaction,
// one invoice, no duplicate systems).
//
// Deliberately NOT the recurring-plan markInvoicePaidAndResumePlan() helper
// (invoiceLifecycle.js), which is hardcoded to monthlyInvoiceModel and also runs
// plan-resume logic that does not apply to one-time / installment projects.

// Settles money against a project invoice (invoiceModel). This is the ONE shared place that
// changes an invoice's paid-state — status is always DERIVED from invoice.amountPaid vs
// invoice.amount, never hardcoded by a caller (SSOT — see doc 52).
//
//   - amount: how much is being applied NOW (defaults to the invoice's full amount, so existing
//     full-payment callers are unchanged). Pass a smaller amount for a partial/wallet-only part
//     of a combined wallet+UPI payment.
//   - existingTransaction: when the caller already created the completed transaction for this
//     money (e.g. deductWalletInstant's wallet debit), pass it here so this helper links it
//     instead of creating a second transaction for the same payment. Omit to have this helper
//     create the transaction itself (the original admin "Record Payment" / approval behaviour).
const markProjectInvoicePaid = async ({
  invoice,
  customerId,
  paymentMethod,
  transactionReference,
  notes,
  actorId,
  amount,
  existingTransaction = null,
  // Method-specific details (bank transfer mode, cheque bank/date) — see helpers/paymentEvidence.js.
  paymentDetails = {},
  // Evidence the caller already validated up front (so a bad reference is refused before the
  // caller creates anything). Omit to have it validated here.
  preparedEvidence = null,
  session = null,
  // When the money was received, if earlier than now: a project the admin creates back-dated
  // (adminCreateProjectOrder.js billingDate). Sets the payment's `date` and the invoice's paidDate;
  // the transaction's own createdAt and verificationDate stay the real time it was recorded.
  paidAt = null,
}) => {
  const amountNow = Number(amount != null ? amount : invoice.amount);
  const receivedAt = paidAt ? new Date(paidAt) : new Date();

  let transaction = existingTransaction;
  if (!transaction) {
    const transactionId = `INVPAID${String(invoice.invoiceNumber).replace(/[^a-zA-Z0-9]/g, "")}${Date.now()}`;
    const evidence = preparedEvidence || await preparePaymentEvidence({
      paymentMethod,
      reference: transactionReference,
      details: paymentDetails,
      transactionId,
      capturedVia: "admin",
    });
    transactionReference = evidence.reference;
    const paymentEvidence = evidence.paymentEvidence;
    transaction = new transactionModel({
      userId: customerId,
      orderId: invoice.orderId,
      invoiceId: invoice._id,
      transactionId,
      upiTransactionId: transactionReference || null,
      paymentEvidence,
      amount: amountNow,
      status: "completed",
      paymentStatus: "approved",
      type: "payment",
      sourceType: "invoice",
      description: `Payment recorded for invoice ${invoice.invoiceNumber}`,
      paymentMethod: paymentMethod || "cash",
      verifiedBy: actorId,
      verificationDate: new Date(),
      date: receivedAt,
    });
    await transaction.save({ session });
  } else if (!transaction.invoiceId) {
    // Link a pre-existing transaction (e.g. a wallet debit) to this invoice if not linked yet.
    transaction.invoiceId = invoice._id;
    await transaction.save({ session });
  }

  // Payment SSOT (helpers/orderPaymentTotals.js): what an invoice has been paid is DERIVED from
  // the completed transactions pointing at it — never accumulated blindly. Was:
  // `amountPaid += amountNow`, which trusted the caller's arithmetic and silently drifted the
  // moment a caller ran twice, or ran and then threw. That is exactly how a service invoice was
  // credited for a payment that was still pending approval: the invoice read PAID while its only
  // transaction was 'pending', leaving the order permanently unapprovable. Deriving makes a
  // repeated call idempotent (the same transaction is counted once, not twice) and makes it
  // impossible for uncompleted money to appear as paid.
  const linkedCount = await transactionModel.countDocuments({ invoiceId: invoice._id }).session(session);
  const derived = await getInvoiceAmountReceived(invoice._id, { session });
  // The fallback applies ONLY when no transaction points at this invoice at all (a legacy
  // caller settling an invoice without a payment row). It must never trigger merely because the
  // derived total is 0 — a linked payment that is still pending derives to exactly 0, and
  // falling back there would credit the invoice for money that has not arrived, recreating the
  // original bug.
  invoice.amountPaid = Math.min(
    Number(invoice.amount || 0),
    linkedCount > 0 ? derived : Number(invoice.amountPaid || 0) + amountNow
  );
  invoice.status = deriveInvoiceStatus(invoice.amountPaid, invoice.amount);
  if (invoice.status === "paid") {
    invoice.paidDate = receivedAt;
  }
  invoice.paymentMethod = paymentMethod || invoice.paymentMethod || "cash";
  invoice.transactionReference = transactionReference || invoice.transactionReference || null;
  invoice.markedPaidBy = actorId || invoice.markedPaidBy || null;
  if (notes) invoice.notes = notes;
  await invoice.save({ session });
  // Action rules (Reminder.md §4): a fully paid invoice is the "Payment received" action.
  const { isBackdatedDate } = require("./paymentDueDate");
  await require("./actionEvents").paymentReceived(invoice, session, {
    isBackdated: Boolean(paidAt) && isBackdatedDate(receivedAt),
    occurredAt: receivedAt,
  });

  return { invoice, transaction };
};

// Reverses a previously-applied wallet portion when its linked UPI remainder is
// rejected. This is deliberately the counterpart of markProjectInvoicePaid:
// amountPaid, status and paidDate are derived from the remaining settled amount,
// never assigned by a caller.
const reverseProjectInvoicePayment = async ({ invoice, amount, session = null }) => {
  const amountNow = Number(amount || 0);
  if (!invoice || !(amountNow > 0)) return invoice;

  // Same SSOT as markProjectInvoicePaid: re-derive from the completed transactions that remain
  // rather than subtracting the caller's figure. By the time this runs the reversed payment is
  // no longer 'completed', so it drops out of the sum on its own — which also makes a repeated
  // reversal idempotent instead of subtracting the same money twice.
  const linkedCount = await transactionModel.countDocuments({ invoiceId: invoice._id }).session(session);
  const derived = await getInvoiceAmountReceived(invoice._id, { session });
  // Same rule as markProjectInvoicePaid: derive whenever this invoice has payment rows — a
  // fully reversed invoice legitimately derives to 0, so "derived is 0" must not send us down
  // the blind-subtraction path.
  invoice.amountPaid = Math.max(
    0,
    linkedCount > 0 ? derived : Number(invoice.amountPaid || 0) - amountNow
  );
  invoice.status = deriveInvoiceStatus(invoice.amountPaid, invoice.amount);
  if (invoice.status !== "paid") invoice.paidDate = null;
  await invoice.save({ session });
  return invoice;
};

// Creates one project invoice on the shared invoiceModel (invoiceType: "project").
// Used both at create-time (adminCreateProjectOrder) and at approval-time for a
// Pay-Later order that was created without any invoice, so a single invoice model
// backs every project regardless of how it entered the system.
const createProjectInvoice = async ({
  customerId,
  orderId,
  amount,
  lineItems,
  installmentNumber,
  serviceCycleNumber,
  invoiceDate = new Date(),
  dueDate,
  invoiceType = "project",
  session = null,
  paymentPolicyKey,
  isBackdated = false,
}) => {
  const { isBackdatedDate } = require("./paymentDueDate");
  const invoiceNumber = await generateInvoiceNumber({ session });
  const data = {
    userId: customerId,
    orderId,
    invoiceNumber,
    invoiceType,
    ...(paymentPolicyKey ? { paymentPolicyKey } : {}),
    amount,
    status: "unpaid",
    invoiceDate,
    dueDate: dueDate || invoiceDate,
    ...(installmentNumber ? { installmentNumber } : {}),
    ...(serviceCycleNumber ? { serviceCycleNumber } : {}),
    lineItems,
  };
  const invoice = session ? (await invoiceModel.create([data], { session }))[0] : await invoiceModel.create(data);
  // Action rules (Reminder.md §4): "Invoice created", in the same session as the invoice.
  const backdated = Boolean(isBackdated) || isBackdatedDate(invoiceDate);
  if (Number(amount) > 0) await require("./actionEvents").invoiceCreated(invoice, session, { isBackdated: backdated });
  return invoice;
};

module.exports = {
  markProjectInvoicePaid,
  reverseProjectInvoicePayment,
  createProjectInvoice,
  buildLineItemsFromOrder,
};

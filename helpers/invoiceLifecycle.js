const monthlyInvoiceModel = require("../models/monthlyInvoiceModel");
const orderProductModel = require("../models/orderProductModel");
const transactionModel = require("../models/transactionModel");
const { preparePaymentEvidence } = require("./paymentEvidence");

const isMonthlyPlan = (order) =>
  Boolean(order?.productId?.isMonthlyRenewablePlan || order?.productId?.isMonthlyLimitedPlan);

const resumeOrderForPaidInvoice = async (order, session = null) => {
  if (!order || !isMonthlyPlan(order) || order.planStatus === "closed") {
    return false;
  }

  if (order.totalYearlyDaysRemaining !== undefined && order.totalYearlyDaysRemaining <= 0) {
    order.isActive = false;
    order.autoRenewalStatus = "expired";
    await order.save({ session });
    return false;
  }

  const expiryDate = order.currentMonthExpiryDate ? new Date(order.currentMonthExpiryDate) : null;
  if (expiryDate && expiryDate.getTime() <= Date.now()) {
    return false;
  }

  // Don't resume while a different invoice on this same order is still unpaid/overdue — the
  // invoice being settled here has already been saved as "paid" by the caller before this runs,
  // so it never matches this query itself.
  const stillOverdue = await monthlyInvoiceModel
    .exists({ orderId: order._id, status: { $in: ["unpaid", "overdue"] } })
    .session(session);
  if (stillOverdue) {
    return false;
  }

  order.isActive = true;
  order.autoRenewalStatus = "active";
  await order.save({ session });
  return true;
};

const generateInvoiceTransactionId = (invoice) => {
  const invoiceKey = String(invoice?.invoiceNumber || invoice?._id || "invoice").replace(/[^a-zA-Z0-9]/g, "");
  return `INVPAID${invoiceKey}${Date.now()}${Math.floor(Math.random() * 10000)}`;
};

const findCompletedInvoiceTransaction = async (invoiceId, session = null) =>
  transactionModel
    .findOne({
      invoiceId,
      status: "completed",
    })
    .session(session);

const ensureCompletedInvoiceTransaction = async ({
  invoice,
  order,
  paymentMethod,
  transactionReference,
  paymentDetails = {},
  markedPaidBy,
  transaction = null,
  session = null,
  paidAt = null,
}) => {
  if (transaction) {
    transaction.invoiceId = transaction.invoiceId || invoice._id;
    transaction.orderId = transaction.orderId || invoice.orderId;
    transaction.sourceType = transaction.sourceType || "invoice";
    transaction.status = "completed";
    transaction.paymentStatus = "approved";
    transaction.verifiedBy = transaction.verifiedBy || markedPaidBy || null;
    transaction.verificationDate = transaction.verificationDate || new Date();
    await transaction.save({ session });
    return transaction;
  }

  const existingTransaction = await findCompletedInvoiceTransaction(invoice._id, session);
  if (existingTransaction) {
    return existingTransaction;
  }

  const transactionId = generateInvoiceTransactionId(invoice);
  const { reference, paymentEvidence } = await preparePaymentEvidence({
    paymentMethod,
    reference: transactionReference,
    details: paymentDetails,
    transactionId,
    capturedVia: "admin",
  });
  const completedTransaction = new transactionModel({
    userId: invoice.userId,
    orderId: invoice.orderId,
    invoiceId: invoice._id,
    transactionId,
    upiTransactionId: reference || null,
    paymentEvidence,
    amount: invoice.amount,
    status: "completed",
    paymentStatus: "approved",
    type: "renewal",
    sourceType: "invoice",
    description: `Payment for invoice ${invoice.invoiceNumber || invoice._id}`,
    paymentMethod: paymentMethod || "upi",
    verifiedBy: markedPaidBy || null,
    verificationDate: new Date(),
    date: paidAt ? new Date(paidAt) : new Date(),
    renewalNumber: invoice.renewalMonth || null,
    renewalPeriodStart: invoice.renewalPeriodStart || null,
    renewalPeriodEnd: invoice.renewalPeriodEnd || null,
    productId: order?.productId?._id || order?.productId || null,
  });

  await completedTransaction.save({ session });
  return completedTransaction;
};

const markInvoicePaidAndResumePlan = async ({
  invoiceId,
  paymentMethod,
  transactionReference,
  paymentDetails = {},
  markedPaidBy,
  internalNote,
  transaction = null,
  session = null,
  paidAt = null,
}) => {
  const invoice = await monthlyInvoiceModel.findById(invoiceId).session(session);
  if (!invoice) {
    const error = new Error("Invoice not found");
    error.statusCode = 404;
    throw error;
  }

  if (invoice.status === "cancelled") {
    const error = new Error("Cancelled invoice cannot be marked as paid");
    error.statusCode = 400;
    throw error;
  }

  const order = await orderProductModel
    .findById(invoice.orderId)
    .populate("productId")
    .session(session);

  const completedTransaction = await ensureCompletedInvoiceTransaction({
    invoice,
    order,
    paymentMethod,
    transactionReference,
    paymentDetails,
    markedPaidBy,
    transaction,
    session,
    paidAt,
  });

  invoice.status = "paid";
  invoice.paidDate = paidAt ? new Date(paidAt) : new Date();
  invoice.paymentMethod = completedTransaction.paymentMethod || paymentMethod || invoice.paymentMethod || null;
  invoice.transactionReference =
    completedTransaction.upiTransactionId ||
    transactionReference ||
    completedTransaction.transactionId ||
    invoice.transactionReference ||
    null;
  invoice.markedPaidBy = markedPaidBy || invoice.markedPaidBy || null;
  if (internalNote !== undefined) {
    invoice.internalNote = internalNote || null;
  }
  await invoice.save({ session });
  // Action rules (Reminder.md §4): "Payment received", in the same session as the invoice.
  const { isBackdatedDate } = require("./paymentDueDate");
  await require("./actionEvents").paymentReceived(invoice, session, {
    isBackdated: Boolean(paidAt) && isBackdatedDate(invoice.paidDate),
    occurredAt: invoice.paidDate,
  });

  const planResumed = await resumeOrderForPaidInvoice(order, session);

  return {
    invoice,
    order,
    transaction: completedTransaction,
    planResumed,
  };
};

module.exports = {
  markInvoicePaidAndResumePlan,
};

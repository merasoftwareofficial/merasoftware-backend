const MonthlyInvoice = require('../models/monthlyInvoiceModel');
const Invoice = require('../models/invoiceModel');
const Transaction = require('../models/transactionModel');

const OPEN_STATUSES = new Set(['unpaid', 'partially_paid', 'overdue']);
const STATEMENT_TYPES = new Set(['project_final', 'service_statement']);

function attachPendingPaymentToInvoices(invoices, pendingTxns = []) {
  const list = Array.isArray(invoices) ? invoices : [];
  if (!list.length) return [];
  const txns = Array.isArray(pendingTxns) ? pendingTxns : [];
  return list.map((raw) => {
    const doc = typeof raw?.toObject === 'function' ? raw.toObject() : { ...raw };
    if (!OPEN_STATUSES.has(doc.status) || STATEMENT_TYPES.has(doc.invoiceType)) return doc;
    const invId = String(doc._id || '');
    const ordId = String(doc.orderId?._id || doc.orderId || '');
    const hasPending = txns.some((tx) => {
      if (!tx) return false;
      const txInvId = tx.invoiceId ? String(tx.invoiceId) : '';
      if (txInvId) return txInvId === invId;
      const txOrdId = tx.orderId ? String(tx.orderId) : '';
      if (!txOrdId || txOrdId !== ordId) return false;
      if (tx.installmentNumber != null && doc.installmentNumber != null) {
        return Number(tx.installmentNumber) === Number(doc.installmentNumber);
      }
      return true;
    });
    return hasPending ? { ...doc, hasPendingPayment: true } : doc;
  });
}

// Shared projection for full payment workspace and scoped customer reads.
async function readCustomerInvoices(filter) {
  const [monthly, project] = await Promise.all([
      MonthlyInvoice
        .find(filter)
        .select("orderId invoiceNumber amount status invoiceDate dueDate paidDate paymentMethod transactionReference createdAt")
        .populate({ path: "orderId", select: "productId projectSnapshot servicePlanSnapshot orderItems", populate: { path: "productId", select: "serviceName" } })
        .sort({ createdAt: -1 }),
      Invoice
        .find(filter)
        .select("orderId invoiceNumber invoiceType amount amountPaid status invoiceDate dueDate paidDate installmentNumber serviceCycleNumber lineItems paymentMethod transactionReference createdAt")
        .populate({ path: "orderId", select: "productId projectSnapshot servicePlanSnapshot orderItems", populate: { path: "productId", select: "serviceName" } })
        .sort({ createdAt: -1 }),
  ]);
  const combined = [...monthly, ...project].sort((a, b) => new Date(b.invoiceDate) - new Date(a.invoiceDate));
  const orderIds = [...new Set(combined.map((inv) => String(inv.orderId?._id || inv.orderId || '')).filter(Boolean))];
  const pendingTxns = orderIds.length
    ? await Transaction.find({ orderId: { $in: orderIds }, status: 'pending', type: 'payment' })
        .select('orderId invoiceId installmentNumber')
        .lean()
    : [];
  return attachPendingPaymentToInvoices(combined, pendingTxns);
}
readCustomerInvoices.attachPendingPaymentToInvoices = attachPendingPaymentToInvoices;
module.exports = readCustomerInvoices;

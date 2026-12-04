const mongoose = require('mongoose');
const Reservation = require('../models/offerReservationModel');
const Order = require('../models/orderProductModel');
const Transaction = require('../models/transactionModel');
const User = require('../models/userModel');
const Invoice = require('../models/invoiceModel');

// Only unused/unpaid or settled-cancelled reservations are reusable. Unrefunded financial history is never reset.
async function hasSettledRefundForCancelledOrder(projectId, order, session) {
  if (await Transaction.exists({ orderId: projectId, type: 'payment', status: 'pending' }).session(session)) return false;
  const txns = await Transaction.find({ orderId: projectId, type: { $in: ['payment', 'refund'] }, status: 'completed' })
    .select('type amount').session(session).lean();
  let completedPaid = 0;
  let completedRefunded = 0;
  for (const txn of txns) {
    if (txn.type === 'payment') completedPaid += Number(txn.amount || 0);
    else if (txn.type === 'refund') completedRefunded += Number(txn.amount || 0);
  }
  if (completedPaid > 0) return Math.max(Number(order?.refundTotal || 0), completedRefunded) >= completedPaid;
  if (Number(order?.totalAmount || 0) === 0) return true;
  const hasPaidInvoice = await Invoice.exists({ orderId: projectId, invoiceType: 'project', $or: [{ status: 'paid' }, { amountPaid: { $gt: 0 } }] }).session(session);
  const hasPaidOrder = Boolean(order && (Number(order.paidAmount || 0) > 0 || order.paymentComplete));
  return !hasPaidInvoice && !hasPaidOrder;
}

async function releaseProjectReservation({ projectId, actorId = null, deleting = false, allowSettledRelease = false, session }) {
  const rows = await Reservation.find({ projectId }).session(session);
  for (const row of rows) {
    await User.updateOne({ _id: row.userId }, { $inc: { __v: 1 } }, { session });
    const order = await Order.findById(projectId).session(session);
    if (order && String(order.userId) !== String(row.userId)) continue;
    if (order && !deleting && order.orderVisibility !== 'cancelled') continue;
    if (row.resolution?.status === 'force_applied' || Number(row.resolution?.walletCredit || 0) > 0) continue;
    if (allowSettledRelease && order && order.orderVisibility === 'cancelled') {
      if (!(await hasSettledRefundForCancelledOrder(projectId, order, session))) continue;
    } else {
      if (row.confirmedAt) continue;
      // Even refunded completed payments require deliberate financial review unless explicitly settled via cancellation.
      if (await Transaction.exists({ orderId: projectId, type: 'payment', status: { $in: ['pending', 'completed'] } }).session(session)) continue;
      if (await Invoice.exists({ orderId: projectId, invoiceType: 'project', $or: [{ status: 'paid' }, { amountPaid: { $gt: 0 } }] }).session(session)) continue;
      if (order && (Number(order.paidAmount || 0) > 0 || order.paymentComplete)) continue;
    }
    row.releases.push({ projectId, actorId, at: new Date(), reason: deleting ? 'project_deleted' : order ? 'project_cancelled' : 'missing_project',
      resolution: row.resolution?.toObject?.() || row.resolution || null });
    row.projectId = null;
    if (allowSettledRelease) row.confirmedAt = null;
    row.resolution = null;
    row.pricingNextCheckAt = new Date(0);
    row.pricingLockedUntil = null;
    await row.save({ session });
    // Preserve the old order's agreement; its reservation link is no longer active.
    if (order) await Order.updateOne({ _id: projectId, offerReservationId: row._id }, { $unset: { offerReservationId: 1 } }, { session });
  }
}

// Repair historical cancelled/missing links through the same guarded, transactional operation.
async function repairUserReservationLinks(userId) {
  const rows = await Reservation.find({ userId, projectId: { $ne: null } }).select('projectId confirmedAt').lean();
  for (const row of rows) {
    const order = await Order.findById(row.projectId).select('orderVisibility totalAmount refundTotal').lean();
    if (order && order.orderVisibility !== 'cancelled') continue;
    if (row.confirmedAt) {
      if (!order || order.orderVisibility !== 'cancelled') continue;
      await mongoose.connection.transaction(async session => {
        const settled = await hasSettledRefundForCancelledOrder(row.projectId, order, session);
        if (settled) await releaseProjectReservation({ projectId: row.projectId, allowSettledRelease: true, session });
      });
      continue;
    }
    await mongoose.connection.transaction(session => releaseProjectReservation({ projectId: row.projectId, session }));
  }
}
module.exports = { releaseProjectReservation, repairUserReservationLinks };

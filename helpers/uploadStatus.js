// SSOT for the status of one client upload (merasoftware/src/docs/plan.md §4 "Plan communication"):
//   pending -> under_review -> in_progress <-> paused -> completed | rejected
// Done and rejected (Stopped) are final. Every change is kept in statusHistory with the note the client sees,
// and the client is told (helpers/servicePlanNotifications.js).
//
// Under review is set automatically the first time our team downloads the upload
// (downloadUploadRequestZip.js); In progress, Pause, Done, and Stop (rejected) are controlled manually by Admin.
const mongoose = require('mongoose');
const UpdateRequest = require('../models/updateRequestModel');
const Order = require('../models/orderProductModel');
const { getDownloadableFiles } = require('./orderUploadHistory');

const FROM = {
  under_review: ['pending'],
  in_progress: ['pending', 'under_review', 'paused'],
  paused: ['in_progress'],
  completed: ['pending', 'under_review', 'in_progress', 'paused'],
  rejected: ['pending', 'under_review', 'in_progress', 'paused'],
};
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };

async function setUploadStatus({ requestId, status, note = '', actorId = null, auto = false }) {
  if (!FROM[status]) fail('Choose Under review, In progress, Pause, Done or Stop');
  if (typeof note !== 'string' || note.trim().length > 2000) fail('The note can be at most 2000 characters');
  const cleanNote = note.trim();
  if (status === 'rejected' && !cleanNote) fail('Write the reason, so the client knows what to send again');

  let result;
  await mongoose.connection.transaction(async (session) => {
    const request = await UpdateRequest.findById(requestId).session(session);
    if (!request) fail('Upload not found', 404);
    const order = await Order.findById(request.updatePlanId).select('isServicePlan serviceCurrentCycleStart serviceAccessUsedInCycle').session(session);
    if (!order) fail('Order not found', 404);
    if (!order.isServicePlan && status === 'completed' && !auto) {
      fail(
        request.upgradeId
          ? 'Complimentary upgrade uploads complete automatically when the upgrade is marked completed'
          : 'One-time project uploads complete automatically at 100% progress',
        422,
      );
    }
    if (!FROM[status].includes(request.status || 'pending')) {
      fail(auto ? 'already-moved' : `This upload is already ${String(request.status).replace('_', ' ')}`, 409);
    }
    if (!auto && (request.status || 'pending') === 'pending' && status === 'in_progress' && getDownloadableFiles(request.files).length > 0 && !request.firstDownloadedAt) {
      fail('Download the uploaded files first', 400);
    }
    const now = new Date();
    request.status = status;
    if (status === 'completed') request.completedAt = now;
    request.statusHistory.push({ status, note: cleanNote, by: actorId, auto, at: now });

    // A rejected plan upload did not do its job, so it gives its update back — only for the
    // cycle it was counted in (a later cycle's counter was already reset), and only once.
    let allowanceReturned = false;
    if (order.isServicePlan && status === 'rejected' && !request.allowanceReturnedAt) {
      const sameCycle = !order.serviceCurrentCycleStart || request.createdAt >= order.serviceCurrentCycleStart;
      if (sameCycle && Number(order.serviceAccessUsedInCycle || 0) > 0) {
        await Order.updateOne(
          { _id: order._id, serviceAccessUsedInCycle: { $gt: 0 } },
          { $inc: { serviceAccessUsedInCycle: -1, serviceAccessUsedTotal: -1 } },
          { session },
        );
        request.allowanceReturnedAt = now;
        allowanceReturned = true;
      }
    }
    await request.save({ session });
    result = { requestId: String(request._id), status, note: cleanNote, step: request.statusHistory.length, allowanceReturned };
  });
  require('./servicePlanNotifications').notifyUploadStatus(result.requestId, status, result.note, result.step, { emitAction: !auto, auto });
  return result;
}

// Our team downloaded the upload: data is now under review. Quiet when it already moved on.
async function markUnderReviewOnDownload(requestId, actorId) {
  try {
    return await setUploadStatus({ requestId, status: 'under_review', actorId, auto: true });
  } catch (error) {
    if (error.statusCode === 409 || error.statusCode === 422) return null;
    throw error;
  }
}

/** Marks all open uploads on a One-Time project (or one complimentary upgrade) as completed when finished. */
async function completeProjectUploadsOnFinish(orderId, actorId = null, { upgradeId = null, note = 'Project reached 100% completion' } = {}) {
  if (!orderId) return 0;
  const now = new Date();
  const res = await UpdateRequest.updateMany(
    {
      updatePlanId: orderId,
      ...(upgradeId ? { upgradeId } : {}),
      $or: [{ status: { $in: ['pending', 'under_review', 'in_progress', 'paused'] } }, { status: { $exists: false } }, { status: null }],
    },
    {
      $set: { status: 'completed', completedAt: now },
      $push: { statusHistory: { status: 'completed', note, by: actorId || null, auto: true, at: now } },
    },
  );
  return Number(res?.modifiedCount || 0);
}

module.exports = { setUploadStatus, markUnderReviewOnDownload, completeProjectUploadsOnFinish };

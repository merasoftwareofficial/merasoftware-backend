const mongoose = require("mongoose");
const updateRequestModel = require("../models/updateRequestModel");
const orderModel = require("../models/orderProductModel");

// Shared source of truth for "what has the customer uploaded against this order".
//
// Read-only. Used by both the customer-facing endpoint and the admin one, so neither
// side can ever show a different history or a different set of files — the same
// arrangement clientDocumentsTimeline.js provides for admin-sent documents.
//
// Why the order alone is not enough to find the records:
// An upload is always recorded against whichever order supplied the allowance
// (submitUpdateRequest.js stores it as updatePlanId). Verified against live data, that
// lands in three different shapes:
//   1. a service linked to a project   (updatePlanId = the service, linkedProjectOrderId = the project)
//   2. a standalone service            (updatePlanId = the service, no project)
//   3. the project/plan order itself   (updatePlanId = that order)
// So a project has to be asked for its own records AND those of every service linked to
// it, or its uploads stay invisible — which is exactly what the project page showed
// before this helper existed. A service order is asked for its own records only; its
// parent project is where the combined view lives, and repeating them in both places
// would show the same upload twice.

const toObjectId = (value) => {
  try {
    return new mongoose.Types.ObjectId(String(value));
  } catch (error) {
    return null;
  }
};

// Direct-download URL for a stored file.
// downloadLink was historically dropped by the schema, so every pre-existing file has
// only driveFileId. Derive from that and fall back to the stored link when present,
// so old and new records behave identically.
const buildDownloadLink = (file) => {
  if (file?.downloadLink) return file.downloadLink;
  if (file?.driveFileId) return `https://drive.google.com/uc?export=download&id=${file.driveFileId}`;
  return file?.driveLink || "";
};

/**
 * Has this file passed its expiry?
 * fileCleanupScheduler.js removes expired files from Drive, so an expired row can be
 * listed but never fetched.
 */
const isFileExpired = (file, now = new Date()) =>
  Boolean(file?.expirationDate) && new Date(file.expirationDate) < now;

/**
 * The files of one upload that can actually be fetched from Drive right now.
 *
 * The single answer to "which files are downloadable" — the listing uses it to decide
 * whether to offer a download, and the zip route uses it to decide what to put in the
 * archive. Keeping the test here means the two can never disagree and offer a download
 * that then produces an empty zip.
 */
const getDownloadableFiles = (files, now = new Date()) =>
  (files || []).filter((file) => file?.driveFileId && !isFileExpired(file, now));

/**
 * New for our team: not downloaded yet, and able to be downloaded. An upload still in delivery or
 * with only expired files would otherwise hold the count with nothing to press.
 */
const isNewUpload = (request, now = new Date()) =>
  request.awaitingFirstDownload === true
  && (request.deliveryStatus || "ready") === "ready"
  && getDownloadableFiles(request.files, now).length > 0;

/**
 * How many uploads of these orders are new for our team (the admin Uploaded Data badge).
 * @param {Array} ownerIds the order ids that carry the uploads, as resolveUploadOwnerIds gives them.
 * @param {*} userId the order owner, the same scope an admin's upload history reads.
 */
const countNewUploads = async (ownerIds, userId) => {
  const requests = await updateRequestModel
    .find({ updatePlanId: { $in: ownerIds }, userId, awaitingFirstDownload: true })
    .select("awaitingFirstDownload deliveryStatus files")
    .lean();
  return requests.filter((request) => isNewUpload(request)).length;
};

/**
 * Which order ids carry this order's uploads.
 * A project also owns the records of the services linked to it; a service owns only its own.
 */
const resolveUploadOwnerIds = async (orderId, knownOrder = null) => {
  const orderObjectId = toObjectId(orderId);
  if (!orderObjectId) return [];

  const order = knownOrder || await orderModel
    .findById(orderObjectId)
    .select("_id isServicePlan")
    .lean();
  if (!order) return [];

  const ids = [order._id];

  if (!order.isServicePlan) {
    const linkedServices = await orderModel
      .find({ linkedProjectOrderId: order._id, isServicePlan: true })
      .select("_id")
      .lean();
    linkedServices.forEach((service) => ids.push(service._id));
  }

  return ids;
};

/**
 * The upload history for one order, newest first.
 *
 * @param {string} orderId
 * @param {object} [options]
 * @param {string} [options.userId] restrict to this customer's records; omit for admin reads.
 * @param {object} [options.order] the order, { _id, isServicePlan }, when the caller already read it.
 * @param {boolean} [options.forTeam] add `isNew` to each entry; only our team's reads ask for it.
 * @returns {Promise<Array>} one entry per upload attempt
 */
const getOrderUploadHistory = async (orderId, { userId, order = null, forTeam = false } = {}) => {
  const ownerIds = await resolveUploadOwnerIds(orderId, order);
  if (ownerIds.length === 0) return [];

  const query = { updatePlanId: { $in: ownerIds } };
  // A customer read is scoped to their own records; an admin read is not, so that an
  // admin looking at a client's order sees that client's uploads rather than their own.
  if (userId) {
    const userObjectId = toObjectId(userId);
    if (!userObjectId) return [];
    query.userId = userObjectId;
  }

  const requests = await updateRequestModel
    .find(query)
    .select("_id userId updatePlanId upgradeId status deliveryStatus createdAt instructions files statusHistory completedAt allowanceReturnedAt awaitingFirstDownload")
    .sort({ createdAt: -1 })
    .lean();
  // Status is kept for plan uploads only (helpers/uploadStatus.js); a project's history also
  // holds its linked plans' uploads, so each row says which kind it is.
  // With the order known this needs no read: every id after the first is a linked service.
  const planOrderIds = new Set(order
    ? ownerIds.filter((id, index) => index > 0 || order.isServicePlan).map(String)
    : (await orderModel.find({ _id: { $in: ownerIds }, isServicePlan: true }).select("_id").lean()).map((row) => String(row._id)));

  const now = new Date();
  let upgradesList = Array.isArray(order?.complimentaryUpgrades) ? order.complimentaryUpgrades : null;
  if (!upgradesList && requests.some((r) => r.upgradeId)) {
    const orderRow = await orderModel.findById(orderId).select("complimentaryUpgrades").lean();
    upgradesList = Array.isArray(orderRow?.complimentaryUpgrades) ? orderRow.complimentaryUpgrades : [];
  }
  const upgradeNumberById = new Map(
    (upgradesList || []).map((upg) => [String(upg._id), upg.upgradeNumber || null])
  );

  return requests.map((request) => {
    const files = (request.files || []).map((file) => {
      const isExpired = isFileExpired(file, now);
      return {
        id: String(file._id || ""),
        name: file.originalName || file.filename || "",
        type: file.type || "",
        size: file.size || 0,
        driveFileId: file.driveFileId || "",
        viewLink: file.driveLink || file.embedLink || "",
        downloadLink: isExpired ? "" : buildDownloadLink(file),
        expiresAt: file.expirationDate || null,
        isExpired,
      };
    });

    return {
      id: String(request._id),
      orderId: String(request.updatePlanId || ""),
      upgradeId: request.upgradeId ? String(request.upgradeId) : null,
      upgradeNumber: request.upgradeId ? (upgradeNumberById.get(String(request.upgradeId)) ?? null) : null,
      isUpgradeUpload: Boolean(request.upgradeId),
      isPlanUpload: planOrderIds.has(String(request.updatePlanId || "")),
      status: request.status,
      deliveryStatus: request.deliveryStatus || 'ready',
      createdAt: request.createdAt,
      notes: (request.instructions || []).map((note) => ({
        text: note?.text || "",
        timestamp: note?.timestamp || null,
      })),
      files,
      // Our team's status changes with the note the client sees (helpers/uploadStatus.js);
      // who made the change is not shown.
      statusHistory: (request.statusHistory || []).map((entry) => ({
        status: entry.status,
        note: entry.note || "",
        auto: Boolean(entry.auto),
        at: entry.at || null,
      })),
      completedAt: request.completedAt || null,
      allowanceReturned: Boolean(request.allowanceReturnedAt),
      // Same test the zip route runs, so a listing never offers a download that would
      // produce an empty archive.
      hasDownloadableFiles: getDownloadableFiles(request.files, now).length > 0,
      ...(forTeam ? { isNew: isNewUpload(request, now) } : {}),
    };
  });
};

module.exports = {
  getOrderUploadHistory,
  resolveUploadOwnerIds,
  countNewUploads,
  buildDownloadLink,
  getDownloadableFiles,
  isFileExpired,
};

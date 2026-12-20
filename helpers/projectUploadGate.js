const { isProjectPaymentDue } = require("./projectDuePayment");
const { getOrderState, STATUS } = require("./orderStatusEngine");

// A package sold without portal uploads (package setting portalUploads: false, frozen on the
// project's agreement by projectPricing.js). Custom projects and older packages have no setting.
const projectAllowsUploads = (order) => order?.projectSnapshot?.salesAgreement?.package?.portalUploads !== false;

// A monthly package is a plan order (src/docs/monthlypackage.md): its uploads follow the plan allowance
// (serviceAllowance.js), never this project gate.

// When does a PROJECT refuse an upload?
//
// A project's portal access during development is unlimited — there is no allowance to
// spend and no counter to check (see helpers/uploadType.js). What does gate it is the
// project's own state, and ProjectDetails.js already states that rule for the button:
//
//   isUploadLocked = hasUnpaidInvoice || isOrderPendingApproval
//                    || isProjectComplete || isOrderCancelled
//
// Until now that rule lived ONLY in the UI, while POST /user-request-update is reachable
// directly. deleteProduct.js makes the same point about its own guard: "This guard is
// enforced here, not only in the UI, because this route is reachable directly." So the
// server states it too.
//
// Each condition is answered by the module that already owns it, not re-derived here:
//   cancelled / complete  -> orderStatusEngine.getOrderState (the status SSOT)
//   payment due           -> projectDuePayment.getDueUnpaidInvoiceFilter (the due-invoice SSOT)
//   pending approval      -> orderVisibility, the same field the UI reads
// Restating any of them here is exactly how the server and the button would drift apart.

/**
 * May this project order accept an upload right now?
 *
 * @param {object} order a project order document
 * @returns {Promise<string|null>} the refusal message, or null when the upload may proceed
 */
const assertProjectAcceptsUpload = async (order, { session = null, now = new Date(), upgradeId = null } = {}) => {
  const state = getOrderState(order);

  if (state.code === STATUS.CANCELLED) {
    return "This project has been cancelled and cannot accept uploads";
  }

  if (state.code === STATUS.DEACTIVATED || order?.projectDeactivated) {
    return "This project has been deactivated due to inactivity and cannot accept uploads";
  }

  if (upgradeId) {
    const upgrade = (order?.complimentaryUpgrades || []).find((item) => String(item._id) === String(upgradeId));
    if (!upgrade) return "Complimentary upgrade not found on this project";
    if (upgrade.status !== "in_progress") return "This complimentary upgrade is already completed and cannot accept uploads";
    return null;
  }

  if (!projectAllowsUploads(order)) {
    return "This project does not include portal uploads. You will get progress updates here.";
  }

  if (state.code === STATUS.COMPLETED || Number(order.projectProgress || 0) >= 100) {
    return "This project is complete and cannot accept uploads";
  }

  if (order.orderVisibility === "pending-approval") {
    return "This project is awaiting payment approval. Uploads open once it is approved.";
  }

  if (order.paymentPolicy) {
    const access = await require('./offerPaymentPolicy').getPaymentAccess(order);
    return access.allowed ? null : access.reason;
  }

  if (await isProjectPaymentDue(order)) {
    return "A payment is due on this project. Uploads open once the payment is recorded.";
  }

  return null;
};

module.exports = { assertProjectAcceptsUpload, projectAllowsUploads };

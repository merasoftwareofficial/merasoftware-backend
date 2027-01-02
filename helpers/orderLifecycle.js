// Order lifecycle guards — the rules about which visibility transitions are legal.
//
// A cancelled order is terminal: its money has been settled and refunded, and there is
// deliberately no un-cancel action. But four separate code paths flip an order back to
// "approved" whenever money settles against it, and none of them knew cancellation existed:
//
//   controller/user/walletPayInstant.js            (installment settle, and full settle)
//   controller/user/transactionApprovalController  (admin approves a still-pending payment)
//   helpers/serviceCycleSettlement.js              (a service's first cycle settles)
//
// Any of those would silently resurrect a cancelled project — an un-cancel through the back
// door. This helper is the single place that decides, so the rule cannot drift apart again.

const { logApproved, ACTOR_TYPE } = require("./orderLifecycleLog");

const TERMINAL_VISIBILITIES = new Set(["cancelled", "switched"]);

// Can this order still be moved to `approved` by a payment settling against it?
const canApproveOrder = (order) => !TERMINAL_VISIBILITIES.has(order?.orderVisibility);

// Apply the "money settled, so this order is approved" transition — but only when the order
// is not in a terminal state. Callers keep their own surrounding logic (installment pointers,
// paidAmount, status); this owns only the visibility decision.
// `actor` is optional so the four existing call sites keep working unchanged; those that know
// who acted pass it, and the one that genuinely has no actor (serviceCycleSettlement.js, driven
// by cron/servicePlanRenewalCron.js with no request behind it) is recorded as 'system' rather
// than pretending a person did it.
//
// The history entry is only appended when the transition ACTUALLY happens — an order already
// approved, or terminally cancelled, returns early and logs nothing, so re-running a settle path
// cannot manufacture a second approval in the timeline.
const markOrderApproved = (order, { actorId = null, actorType = ACTOR_TYPE.SYSTEM } = {}) => {
  if (!canApproveOrder(order)) return false;
  // Nothing to record if it was already approved — but the caller's own logic may still need to
  // run, so this is not an early return of `false`.
  const wasAlreadyApproved = order.orderVisibility === "approved";
  const fromVisibility = order.orderVisibility;

  order.orderVisibility = "approved";
  if (order.status === "pending") order.status = "in_progress";

  if (!wasAlreadyApproved) {
    logApproved(order, { actorId, actorType, fromVisibility });
  }
  return true;
};

// Is this order closed to new money and new work? Used by payment surfaces to refuse
// starting a payment against something that has already been settled, refunded, or switched.
const isOrderCancelled = (order) => TERMINAL_VISIBILITIES.has(order?.orderVisibility);
const isOrderSwitched = (order) => order?.orderVisibility === "switched";

module.exports = {
  canApproveOrder,
  markOrderApproved,
  isOrderCancelled,
  isOrderSwitched,
};

const orderModel = require("../models/orderProductModel");
const invoiceModel = require("../models/invoiceModel");
const { addMonths, getCycleDates, isFinalCycle } = require("./serviceBillingSchedule");
const { syncServiceBillingStatement } = require("./serviceBillingStatement");
const { markOrderApproved } = require("./orderLifecycle");

const settleServiceCycle = async ({ orderId, invoice, now = new Date(), skipNotification = false }) => {
  const service = await orderModel.findOne({ _id: orderId, isServicePlan: true });
  if (!service) throw new Error("Service order not found");
  if (invoice.status !== "paid") return service;

  const cycleNumber = Number(invoice.serviceCycleNumber || service.serviceCurrentCycleNumber || 1);
  const currentCycleNumber = Number(service.serviceCurrentCycleNumber || 1);
  const isOlderCycle = cycleNumber < currentCycleNumber;
  const preservesActiveCycle =
    isOlderCycle ||
    ((Boolean(service.paymentPolicy) || Number(service.servicePlanSnapshot?.paymentDueDays || 0) > 0) &&
      cycleNumber <= currentCycleNumber);
  const awaitingActivation = service.servicePlanStatus === "pending_activation";
  const cycleMonths = Number(service.serviceBillingCycleMonths || 0);
  const olderCycleStart = invoice.invoiceDate || service.serviceCurrentCycleStart || now;
  const cycle = isOlderCycle
    ? { start: olderCycleStart, end: cycleMonths > 0 ? addMonths(olderCycleStart, cycleMonths) : service.serviceCurrentCycleEnd }
    : preservesActiveCycle
      ? { start: service.serviceCurrentCycleStart, end: service.serviceCurrentCycleEnd }
      : getCycleDates(service, cycleNumber, now);
  const history = Array.isArray(service.serviceCycleHistory) ? service.serviceCycleHistory : [];
  const historyIndex = history.findIndex((entry) => Number(entry.cycleNumber) === cycleNumber);
  const entry = {
    cycleNumber,
    cycleStart: cycle.start,
    cycleEnd: cycle.end,
    accessUsed: Number(service.serviceAccessUsedInCycle || 0),
    invoiceId: invoice._id,
    amount: Number(invoice.amount || 0),
    paidAt: invoice.paidDate || now,
  };
  if (historyIndex >= 0) history[historyIndex] = { ...history[historyIndex].toObject?.(), ...entry };
  else history.push(entry);

  service.serviceCycleHistory = history;
  service.serviceCompletedCycles = history.length;
  if (!preservesActiveCycle) {
    service.serviceCurrentCycleNumber = cycleNumber;
    service.serviceCurrentCycleStart = cycle.start;
    service.serviceCurrentCycleEnd = cycle.end;
    service.serviceAccessUsedInCycle = 0;
  }
  const hasOtherUnpaid = await invoiceModel.exists({
    orderId: service._id,
    _id: { $ne: invoice._id },
    invoiceType: { $in: ["project", "plan_renewal"] },
    status: { $in: ["unpaid", "partially_paid", "overdue"] },
  });
  // A paid final cycle remains active until its contracted end date. The scheduler
  // marks it expired when that date arrives; no extra invoice is created.
  if (service.orderVisibility !== 'cancelled' && !['expired', 'inactive', 'cancelled'].includes(service.servicePlanStatus)
      && !(preservesActiveCycle && service.servicePlanStatus === 'paused' && cycleNumber < Number(service.serviceCurrentCycleNumber) && hasOtherUnpaid)) {
    service.servicePlanStatus = hasOtherUnpaid ? 'paused' : (awaitingActivation ? "pending_activation" : "active");
    if (!preservesActiveCycle) service.serviceNextBillingDate = awaitingActivation ? null : cycle.end;
  }

  if (cycleNumber === 1) {
    service.paidAmount = Number(invoice.amountPaid || invoice.amount || 0);
    service.remainingAmount = 0;
    service.paymentComplete = true;
    // A cancelled service stays cancelled — settling its first cycle must never
    // resurrect it (see helpers/orderLifecycle.js).
    markOrderApproved(service);
  }

  await service.save();
  await syncServiceBillingStatement(service);
  // Every paid cycle (wallet purchase, approved UPI, admin start) tells the client once.
  if (!skipNotification) require('./servicePlanNotifications').notifyCyclePaid(service._id, invoice);
  return service;
};

module.exports = { settleServiceCycle };

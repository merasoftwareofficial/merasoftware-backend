const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mongoose = require('mongoose');

const Order = require('../models/orderProductModel');
const Invoice = require('../models/invoiceModel');
const Reservation = require('../models/offerReservationModel');
const { EmailTemplate, EmailPolicy } = require('../models/emailControlModel');
const { addMonths } = require('../helpers/serviceBillingSchedule');
const { resolvePaymentDueDate } = require('../helpers/paymentDueDate');
const { syncDueServiceCycles } = require('../cron/servicePlanRenewalCron');

const apply = process.argv.includes('--apply');
const now = new Date();
const fmt = d => (d ? new Date(d).toISOString().slice(0, 10) : null);

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is missing');
  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Connected. Mode: ${apply ? 'APPLY' : 'DRY-RUN'}`);

  // 1. Retired offer.reserved templates & policies
  const tplCount = await EmailTemplate.countDocuments({ event: 'offer.reserved' });
  const polCount = await EmailPolicy.countDocuments({ event: 'offer.reserved' });
  console.log(`[1] offer.reserved templates: ${tplCount}, policies: ${polCount}`);
  if (apply && (tplCount || polCount)) {
    await EmailTemplate.deleteMany({ event: 'offer.reserved' });
    await EmailPolicy.deleteMany({ event: 'offer.reserved' });
    console.log('    -> Deleted offer.reserved templates/policies.');
  }

  // 2. Pending admin_project reservations that are already confirmed or backdated
  const pendingRes = await Reservation.find({ confirmationStatus: 'pending', origin: 'admin_project' }).lean();
  let resToSkip = 0;
  for (const r of pendingRes) {
    const order = r.projectId ? await Order.findById(r.projectId).select('createdAt').lean() : null;
    const isBackdated = order && new Date(order.createdAt).getTime() < new Date(r.reservedAt).getTime() - 120000;
    if (r.confirmedAt || isBackdated) {
      resToSkip++;
      if (apply) await Reservation.updateOne({ _id: r._id }, { $set: { confirmationStatus: 'not-sent' } });
    }
  }
  console.log(`[2] Pending admin_project reservations to mark not-sent: ${resToSkip}`);

  // 3. Existing backdated monthly service plans
  const plans = await Order.find({
    isServicePlan: true,
    orderVisibility: { $ne: 'cancelled' },
    servicePlanStatus: { $in: ['active', 'paused'] },
    servicePlanStartDate: { $ne: null },
    serviceBillingCycleMonths: { $gt: 0 },
  });

  let fixedInvoices = 0;
  let caughtUpOrders = 0;

  for (const order of plans) {
    const cycleMonths = Number(order.serviceBillingCycleMonths || 0);
    const start = new Date(order.servicePlanStartDate);
    if (!Number.isFinite(start.getTime()) || cycleMonths <= 0) continue;

    // Fix any unpaid plan_renewal invoices whose invoiceDate drifted from cycleStart
    const renewals = await Invoice.find({ orderId: order._id, invoiceType: 'plan_renewal' }).sort({ serviceCycleNumber: 1 });
    for (const inv of renewals) {
      const cycleNo = Number(inv.serviceCycleNumber || 0);
      if (cycleNo < 2) continue;
      const expectedStart = addMonths(start, (cycleNo - 1) * cycleMonths);
      if (inv.status !== 'paid' && Math.abs(new Date(inv.invoiceDate).getTime() - expectedStart.getTime()) > 2 * 60 * 1000) {
        console.log(`    [Plan ${order._id}] Fix Cycle ${cycleNo} invoice ${inv.invoiceNumber}: ${fmt(inv.invoiceDate)} -> ${fmt(expectedStart)}`);
        fixedInvoices++;
        if (apply) {
          inv.invoiceDate = expectedStart;
          inv.dueDate = resolvePaymentDueDate({ order, invoiceDate: expectedStart, cycleNumber: cycleNo });
          inv.isBackdated = true;
          await inv.save();
        }
      }
    }

    // Align order's cycle pointer if behind existing renewal invoices, then catch up missing due cycles
    const lastRenewal = renewals[renewals.length - 1];
    const highestCycle = Math.max(Number(order.serviceCurrentCycleNumber || 1), Number(lastRenewal?.serviceCycleNumber || 1));
    const expectedNextBilling = addMonths(start, highestCycle * cycleMonths);
    const needsCatchup = expectedNextBilling.getTime() <= now.getTime() || (order.serviceNextBillingDate && new Date(order.serviceNextBillingDate).getTime() <= now.getTime());

    if (needsCatchup) {
      console.log(`    [Plan ${order._id}] Needs catch-up from Cycle ${highestCycle} (nextBilling ${fmt(expectedNextBilling)}, status=${order.servicePlanStatus})`);
      caughtUpOrders++;
      if (apply) {
        order.serviceCurrentCycleNumber = highestCycle;
        order.serviceCurrentCycleStart = addMonths(start, (highestCycle - 1) * cycleMonths);
        order.serviceCurrentCycleEnd = expectedNextBilling;
        order.serviceNextBillingDate = expectedNextBilling;
        if (order.servicePlanStatus === 'paused') order.servicePlanStatus = 'active';
        await order.save();
        await syncDueServiceCycles(order._id, now, { skipNotifications: true });
      }
    }
  }

  console.log(`[3] Scanned ${plans.length} plans -> fixedInvoices=${fixedInvoices}, caughtUpOrders=${caughtUpOrders}`);
  await mongoose.disconnect();
}

main().catch(err => { console.error(err); process.exit(1); });

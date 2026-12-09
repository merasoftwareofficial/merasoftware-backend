const orderProductModel = require("../../models/orderProductModel")
const invoiceModel = require("../../models/invoiceModel");
const transactionModel = require("../../models/transactionModel");
const mongoose = require('mongoose');
const { applyOrderSummary, ORDER_SUMMARY_FIELDS, attachOrderState } = require("../../helpers/orderSummary");
const { getDueUnpaidInvoiceFilter, dueInstallment } = require("../../helpers/projectDuePayment");
const { loadBeforeDueRules, buildPaymentDueAlert } = require("../../helpers/paymentDueRibbon");

const getUserOrders = async (req, res) => {
    try {
        // Get the current user's ID from req.userId (which should be set by your auth middleware)
        const userId = req.userId;

        // Convert userId string to MongoDB ObjectId for proper matching
        let userObjectId;
        try {
            userObjectId = mongoose.Types.ObjectId(userId);
        } catch (e) {
            userObjectId = userId; // Fallback if already ObjectId
        }

        // Add userId filter to only get orders for the current user
        // `installments`/`currentInstallment` are added on top of the shared
        // ORDER_SUMMARY_FIELDS (select() is additive) so this controller alone gets what it
        // needs for the due-installment check below, without changing the payload for
        // ORDER_SUMMARY_FIELDS's other callers (getAdminUserWorkspace.js, getMyPaymentWorkspace.js).
        const orders = await applyOrderSummary(
            orderProductModel
                .find({ userId: userObjectId })
                .sort({ createdAt: -1 })
                .select("installments currentInstallment approvedAt paidAmount paymentComplete")
        );

        // Flag project orders whose currently-due installment invoice is unpaid/overdue, so the
        // list's status badge shows "Payment Pending" only when a payment is actually actionable
        // right now — matches getOrderDetails.js's single-order rule (helpers/projectDuePayment.js).
        // A future installment's invoice legitimately stays 'unpaid' until its own
        // progressThreshold is reached; that is not "payment pending" for the customer today.
        // Plan orders (monthlyInvoiceModel-based) never have installments and fall through
        // getDueUnpaidInvoiceFilter's plain orderId+status match unchanged.
        const projectOrders = orders.filter((order) => order.isWebsiteProject);
        const serviceOrders = orders.filter((order) => order.isServicePlan);
        const invoiceFilters = [
            ...projectOrders.map((order) => getDueUnpaidInvoiceFilter(order)),
            ...(serviceOrders.length
                ? [{
                    orderId: { $in: serviceOrders.map((o) => o._id) },
                    invoiceType: { $in: ['project', 'plan_renewal'] },
                    status: { $in: ['unpaid', 'partially_paid', 'overdue'] },
                }]
                : []),
        ];
        const pendingApprovalOrderIds = orders
            .filter((o) => o.orderVisibility === 'pending-approval')
            .map((o) => o._id);
        const [unpaidInvoices, beforeDueRules, pendingPaymentTxns] = await Promise.all([
            invoiceFilters.length
                ? invoiceModel
                    .find({ $or: invoiceFilters })
                    .select('_id orderId invoiceNumber invoiceType status amount amountPaid dueDate installmentNumber createdAt')
                    .sort({ dueDate: 1, createdAt: 1 })
                    .lean()
                : [],
            orders.length ? loadBeforeDueRules() : [],
            pendingApprovalOrderIds.length
                ? transactionModel
                    .find({ orderId: { $in: pendingApprovalOrderIds }, status: 'pending', type: 'payment' })
                    .select('orderId')
                    .lean()
                : [],
        ]);
        const pendingPaymentOrderIds = new Set(pendingPaymentTxns.map((t) => String(t.orderId)));
        const projectOrderIdSet = new Set(projectOrders.map((o) => String(o._id)));
        const unpaidOrderIds = new Set(
            unpaidInvoices
                .filter((inv) => projectOrderIdSet.has(String(inv.orderId)))
                .map((invoice) => String(invoice.orderId))
        );
        const earliestOpenInvoiceByOrder = new Map();
        for (const inv of unpaidInvoices) {
            const oid = String(inv.orderId);
            if (!earliestOpenInvoiceByOrder.has(oid) && Number(inv.amount || 0) > Number(inv.amountPaid || 0)) {
                earliestOpenInvoiceByOrder.set(oid, inv);
            }
        }
        orders.forEach((order) => {
            // A due, unpaid installment counts even before its invoice exists (projectDuePayment.js).
            order.hasUnpaidInvoice = unpaidOrderIds.has(String(order._id)) || (order.isWebsiteProject && Boolean(dueInstallment(order)));
            order.hasPendingPayment = pendingPaymentOrderIds.has(String(order._id)) || (
                Array.isArray(order.installments) && order.installments.some((inst) => inst?.paymentStatus === 'pending-approval')
            );
            // applyOrderSummary already attached orderState, but it ran before hasUnpaidInvoice
            // and hasPendingPayment existed — recompute now so the badge is accurate.
            attachOrderState(order);
            order.paymentDueAlert = buildPaymentDueAlert({
                order,
                invoice: earliestOpenInvoiceByOrder.get(String(order._id)) || null,
                rules: beforeDueRules,
                hasPendingPayment: order.hasPendingPayment,
            });
        });

        console.log('Total projects found:', orders.length);
        console.log('Sample project:', orders[0]);

        // Debug yearly plans (renewable & limited)
        const yearlyPlans = orders.filter(order =>
            order.productId?.isMonthlyRenewablePlan || order.productId?.isMonthlyLimitedPlan
        );
        if (yearlyPlans.length > 0) {
            console.log('Found yearly plans:', yearlyPlans.length);
            console.log('Yearly plan sample:', {
                id: yearlyPlans[0]._id,
                isMonthlyRenewablePlan: yearlyPlans[0].productId?.isMonthlyRenewablePlan,
                isMonthlyLimitedPlan: yearlyPlans[0].productId?.isMonthlyLimitedPlan,
                yearlyPlanDuration: yearlyPlans[0].productId?.yearlyPlanDuration,
                monthlyRenewalCost: yearlyPlans[0].productId?.monthlyRenewalCost,
                monthlyUpdateLimit: yearlyPlans[0].productId?.monthlyUpdateLimit,
                monthlyRenewalPrice: yearlyPlans[0].productId?.monthlyRenewalPrice,
                totalYearlyDaysRemaining: yearlyPlans[0].totalYearlyDaysRemaining,
                currentMonthExpiryDate: yearlyPlans[0].currentMonthExpiryDate,
                currentMonthUpdatesUsed: yearlyPlans[0].currentMonthUpdatesUsed,
                currentMonthUpdatesLimit: yearlyPlans[0].currentMonthUpdatesLimit,
                currentMonthUpdatesRemaining: yearlyPlans[0].currentMonthUpdatesRemaining
            });
        }
        
        res.status(200).json({
            success: true,
            data: orders
        });
    } catch (error) {
        console.error('Error fetching orders:', error);
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

module.exports = getUserOrders

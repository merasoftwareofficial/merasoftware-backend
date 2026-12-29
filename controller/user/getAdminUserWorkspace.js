const { clientLeadFor } = require("../../helpers/wonLead");
const { readLeadRemarksSummary } = require("../../helpers/leadRemarks");
const mongoose = require("mongoose");
const userModel = require("../../models/userModel");
const orderModel = require("../../models/orderProductModel");
const updateRequestModel = require("../../models/updateRequestModel");
const monthlyInvoiceModel = require("../../models/monthlyInvoiceModel");
const invoiceModel = require("../../models/invoiceModel");
const transactionModel = require("../../models/transactionModel");
const { applyOrderSummary, attachOrderState } = require("../../helpers/orderSummary");
const { dueInstallment } = require("../../helpers/projectDuePayment");

const getAdminUserWorkspace = async (req, res) => {
  try {
    if (req.userRole !== "admin") {
      return res.status(403).json({
        message: "Forbidden",
        error: true,
        success: false,
      });
    }

    const customerId = req.query.customerId;
    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return res.status(400).json({
        message: "Valid customerId is required",
        error: true,
        success: false,
      });
    }

    const customerObjectId = new mongoose.Types.ObjectId(customerId);
    const scopedOrder = req.query.orderId;
    if (scopedOrder !== undefined && scopedOrder !== 'general' && !mongoose.isObjectIdOrHexString(scopedOrder)) {
      return res.status(400).json({ success: false, message: 'Valid orderId required' });
    }
    const orderFilter = { userId: customerObjectId, ...(scopedOrder !== undefined ? { _id: scopedOrder === 'general' ? { $in: [] } : scopedOrder } : {}) };
    const recordFilter = { userId: customerObjectId, ...(scopedOrder !== undefined ? { orderId: scopedOrder === 'general' ? null : scopedOrder } : {}) };


    const customer = await userModel
      .findById(customerObjectId)
      .select("name email phone status walletBalance createdAt updatedAt isGuest deletedAt allowLoginFreeUploadLinks")
      .lean();
    // Guests are demo-only accounts (see guestLogin.js) and must never surface
    // in any admin workspace — same boundary getAdminClients.js already
    // enforces for the client list, applied here for the per-client detail
    // view too, since this endpoint takes customerId directly and has no
    // list-level filter to rely on.
    if (!customer || customer.isGuest || customer.deletedAt) {
      return res.status(404).json({
        message: "Customer not found",
        error: true,
        success: false,
      });
    }

    const linkedLead = await clientLeadFor(customerObjectId, { select: "_id status businessName altPhone" }).lean();
    const remarksMap = linkedLead?._id ? await readLeadRemarksSummary([linkedLead._id]) : new Map();
    const remarksSummary = linkedLead?._id
      ? (remarksMap.get(String(linkedLead._id)) || { remarksCount: 0, hasLeadNotes: false, latestRemark: "" })
      : { remarksCount: 0, hasLeadNotes: false, latestRemark: "" };
    customer.leadId = linkedLead?._id || null;
    customer.businessName = linkedLead?.businessName || "";
    customer.altPhone = linkedLead?.altPhone || "";
    customer.category = linkedLead ? linkedLead.status || 'Contacted' : null;
    customer.remarksCount = remarksSummary.remarksCount;
    customer.hasLeadNotes = remarksSummary.hasLeadNotes;
    customer.latestRemark = remarksSummary.latestRemark;

    const [orders, rawOrderRefs, transactions, monthlyInvoices, projectInvoices, updateRequestCounts] = await Promise.all([
      // The payment-history subpage reads these off the order rows to show "Paid" and the
      // installment progress. Added on top of the shared ORDER_SUMMARY_FIELDS (select() is
      // additive) so the payload of its other callers stays unchanged — the same approach
      // getUserOrder.js already uses for its own extra fields.
      applyOrderSummary(
        orderModel
          .find(orderFilter)
          .sort({ createdAt: -1 })
          .select("paidAmount isPartialPayment currentInstallment installments")
      ),
      // Raw (unpopulated) orderId snapshot — used below to tell "no project linked" (e.g. wallet
      // deposit) apart from "project was deleted" (orderId was set but populate resolves to
      // null because the referenced order document no longer exists).
      Promise.all([
        transactionModel.find(recordFilter).select("orderId").lean(),
        monthlyInvoiceModel.find(recordFilter).select("orderId").lean(),
        invoiceModel.find(recordFilter).select("orderId").lean(),
      ]).then(([txnRefs, monthlyRefs, projectRefs]) => {
        const map = new Map();
        [...txnRefs, ...monthlyRefs, ...projectRefs].forEach((doc) => {
          if (doc.orderId) map.set(String(doc._id), String(doc.orderId));
        });
        return map;
      }),
      transactionModel
        .find(recordFilter)
        .select("transactionId upiTransactionId amount status type sourceType paymentMethod invoiceId orderId installmentNumber date createdAt rejectionReason parentTransactionId deletedProjectName deletedProjectType")
        .populate({ path: "orderId", select: "productId projectSnapshot servicePlanSnapshot orderItems", populate: { path: "productId", select: "serviceName" } })
        .sort({ createdAt: -1 }),
      monthlyInvoiceModel
        .find(recordFilter)
        .select("orderId invoiceNumber amount status invoiceDate dueDate paidDate paymentMethod transactionReference createdAt")
        .populate({ path: "orderId", select: "productId projectSnapshot servicePlanSnapshot orderItems", populate: { path: "productId", select: "serviceName" } })
        .sort({ createdAt: -1 }),
      invoiceModel
        .find(recordFilter)
        .select("orderId invoiceNumber invoiceType amount amountPaid status invoiceDate dueDate paidDate installmentNumber lineItems paymentMethod transactionReference createdAt updatedAt deletedProjectName deletedProjectType deletedProjectStartDate deletedProjectDeletedAt deletedProjectPaymentMethod")
        .populate({ path: "orderId", select: "productId projectSnapshot servicePlanSnapshot orderItems", populate: { path: "productId", select: "serviceName" } })
        .sort({ createdAt: -1 }),
      scopedOrder !== undefined ? Promise.resolve([]) : updateRequestModel.aggregate([
        { $match: { userId: customerObjectId } },
        { $group: { _id: null, total: { $sum: 1 }, pending: { $sum: { $cond: [{ $eq: ["$status", "pending"] }, 1, 0] } } } },
      ]),
    ]);

    const markOrderDeleted = (doc) => {
      const plain = doc.toObject();
      const rawOrderId = rawOrderRefs.get(String(doc._id)) || null;
      plain.orderDeleted = Boolean(rawOrderId) && !plain.orderId;
      // Deleted orders resolve to null via populate, so the frontend needs the raw id back
      // (as a plain string, not a live reference) to group same-deleted-project records together.
      if (plain.orderDeleted) plain.orderId = rawOrderId;
      return plain;
    };

    const transactionsWithDeletedFlag = transactions.map(markOrderDeleted);
    const monthlyInvoicesWithDeletedFlag = monthlyInvoices.map(markOrderDeleted);
    const projectInvoicesWithDeletedFlag = projectInvoices.map(markOrderDeleted);

    const pendingPaymentOrderIds = new Set(
      transactionsWithDeletedFlag
        .filter((t) => t.status === "pending" && t.type === "payment" && t.orderId && !t.orderDeleted)
        .map((t) => String(t.orderId._id || t.orderId))
    );
    const unpaidProjectOrderIds = new Set(
      projectInvoicesWithDeletedFlag
        .filter((inv) => ["unpaid", "partially_paid", "overdue"].includes(inv.status) && inv.orderId && !inv.orderDeleted)
        .map((inv) => String(inv.orderId._id || inv.orderId))
    );
    orders.forEach((order) => {
      order.hasPendingPayment =
        pendingPaymentOrderIds.has(String(order._id)) ||
        (Array.isArray(order.installments) && order.installments.some((inst) => inst?.paymentStatus === "pending-approval"));
      order.hasUnpaidInvoice =
        unpaidProjectOrderIds.has(String(order._id)) ||
        (order.isWebsiteProject && Boolean(dueInstallment(order)));
      attachOrderState(order);
    });

    const invoices = [...monthlyInvoicesWithDeletedFlag, ...projectInvoicesWithDeletedFlag].sort(
      (a, b) => new Date(b.invoiceDate) - new Date(a.invoiceDate)
    );

    // Bucketing for the workspace counts. Grouped by the engine's stable `code`
    // (helpers/orderStatusEngine.js, attached by applyOrderSummary) so these counts and the
    // badges the admin page renders can never disagree — they now come from one decision.
    //
    // The previous versions tested order.status for "rejected"/"cancelled"/"canceled", values
    // absent from the status enum, so those branches never matched and a cancelled order was
    // counted as active.
    const isCompletedOrder = (order) =>
      order?.orderState?.code === "completed" || order?.orderState?.code === "plan_closed";

    const isRejectedOrder = (order) =>
      order?.orderState?.code === "rejected" || order?.orderState?.code === "cancelled";

    const isPendingOrder = (order) =>
      order?.orderState?.code === "pending_approval" || order?.orderState?.code === "processing";

    const isActiveOrder = (order) =>
      !isPendingOrder(order) && !isRejectedOrder(order) && !isCompletedOrder(order);

    // Plans and projects are counted apart, split by the order's own flag. The portal page
    // splits with helpers/orderType.js isPlanItem(), which also matches old update-plan
    // categories; production has none of those orders, so both give the same split.
    const planOrders = orders.filter((order) => order?.isServicePlan === true);
    const projectOrders = orders.filter((order) => order?.isServicePlan !== true);

    const activeOrders = projectOrders.filter(isActiveOrder);
    const pendingOrders = projectOrders.filter(isPendingOrder);
    const completedOrders = projectOrders.filter(isCompletedOrder);
    const rejectedOrders = projectOrders.filter(isRejectedOrder);
    const activePlans = planOrders.filter((order) => order?.orderState?.code === "plan_active");
    const updateCount = updateRequestCounts[0]?.total || 0;
    const pendingUpdates = updateRequestCounts[0]?.pending || 0;

    return res.status(200).json({
      message: "Customer workspace data fetched successfully",
      success: true,
      error: false,
      data: {
        customer,
        orders,
        renewals: [],
        transactions: transactionsWithDeletedFlag,
        invoices,
        updates: [],
        plans: [],
        summary: {
          totalOrders: orders.length,
          activeOrders: activeOrders.length,
          pendingOrders: pendingOrders.length,
          completedOrders: completedOrders.length,
          rejectedOrders: rejectedOrders.length,
          activePlans: activePlans.length,
          updateCount,
          pendingUpdates,
          walletBalance: customer.walletBalance || 0,
          invoiceCount: invoices.length,
          transactionCount: transactions.length,
        },
      },
    });
  } catch (error) {
    console.error("Error fetching admin customer workspace:", error);
    return res.status(500).json({
      message: error.message || "Failed to fetch customer workspace",
      success: false,
      error: true,
    });
  }
};

module.exports = getAdminUserWorkspace;

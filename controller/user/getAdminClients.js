const userModel = require("../../models/userModel");
const CallingEntry = require("../../models/callingEntryModel");
const orderModel = require("../../models/orderProductModel");
const invoiceModel = require("../../models/invoiceModel");
const transactionModel = require("../../models/transactionModel");
const readClientActivity = require('../../helpers/clientActivity');
const { clientLeadExtras } = require("../../helpers/wonLead");
const { leadCategoryConfig } = require("../../helpers/leadStatuses");
const { ORDER_SUMMARY_FIELDS, PRODUCT_SUMMARY_FIELDS } = require("../../helpers/orderSummary");
const { getOrderState, isPlanOrder, isServiceOrder, STATUS } = require("../../helpers/orderStatusEngine");

const EMPTY_WORK_SUMMARY = () => ({
  activeProjects: 0,
  activePlans: 0,
  completedProjects: 0,
  completedPlans: 0,
  pendingCount: 0,
  cancelledCount: 0,
  deletedProjects: 0,
});

// Counts each client's projects/plans using the shared orderStatusEngine SSOT,
// plus distinct hard-deleted projects recorded on surviving invoices/transactions.
const readClientWorkSummary = async (clientIds) => {
  if (!clientIds.length) return new Map();
  const [orders, deletedInvoices, deletedTransactions] = await Promise.all([
    orderModel
      .find({ userId: { $in: clientIds } })
      .select(ORDER_SUMMARY_FIELDS)
      .populate("productId", PRODUCT_SUMMARY_FIELDS)
      .lean(),
    invoiceModel
      .find({ userId: { $in: clientIds }, deletedProjectName: { $exists: true, $ne: null } })
      .select("userId orderId")
      .lean(),
    transactionModel
      .find({ userId: { $in: clientIds }, deletedProjectName: { $exists: true, $ne: null } })
      .select("userId orderId")
      .lean(),
  ]);

  const summaryByClient = new Map();
  const ensure = (id) => {
    const key = String(id);
    if (!summaryByClient.has(key)) summaryByClient.set(key, EMPTY_WORK_SUMMARY());
    return summaryByClient.get(key);
  };

  for (const order of orders) {
    const entry = ensure(order.userId);
    const { code } = getOrderState(order);
    const isPlan = isServiceOrder(order) || isPlanOrder(order);
    if (code === STATUS.PLAN_ACTIVE) entry.activePlans += 1;
    else if (code === STATUS.PLAN_CLOSED) entry.completedPlans += 1;
    else if (code === STATUS.COMPLETED) entry.completedProjects += 1;
    else if (code === STATUS.CANCELLED || code === STATUS.REJECTED) entry.cancelledCount += 1;
    else if (code === STATUS.PENDING_APPROVAL || code === STATUS.PROCESSING) entry.pendingCount += 1;
    else if (isPlan) entry.activePlans += 1;
    else entry.activeProjects += 1;
  }

  const deletedIdsByClient = new Map();
  for (const doc of [...deletedInvoices, ...deletedTransactions]) {
    const key = String(doc.userId);
    if (!deletedIdsByClient.has(key)) deletedIdsByClient.set(key, new Set());
    deletedIdsByClient.get(key).add(String(doc.orderId || doc._id));
  }
  for (const [key, ids] of deletedIdsByClient.entries()) {
    ensure(key).deletedProjects = ids.size;
  }

  return summaryByClient;
};

const toTimestamp = (value) => {
  const timestamp = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(timestamp) ? timestamp : 0;
};

const latestCandidate = (candidates) => {
  return candidates.reduce(
    (latest, candidate) => {
      const timestamp = toTimestamp(candidate.value);
      return timestamp > latest.timestamp
        ? { timestamp, value: candidate.value, source: candidate.source }
        : latest;
    },
    { timestamp: 0, value: null, source: "client_created" }
  );
};

async function getAdminClients(req, res, dashboard = false) {
  try {
    if (req.userRole !== "admin") {
      return res.status(403).json({
        message: "Forbidden",
        error: true,
        success: false,
      });
    }

    const clients = await userModel
      .find({ roles: "customer", deletedAt: null, isGuest: { $ne: true } })
      .select("name email phone status createdAt updatedAt")
      .lean();

    const clientIds = clients.map((client) => client._id);
    const [activityByClient, extrasByClient, workByClient, callingSheetCount] = await Promise.all([
      readClientActivity(clientIds),
      // Business name and alternate number live on the client's lead; the list shows and searches them.
      dashboard ? Promise.resolve(new Map()) : clientLeadExtras(clientIds),
      dashboard ? Promise.resolve(new Map()) : readClientWorkSummary(clientIds),
      dashboard ? CallingEntry.countDocuments() : Promise.resolve(0),
    ]);

    const enrichedClients = clients.map((client) => {
      const activity = latestCandidate([
        { value: client.createdAt, source: "client_created" },
        { value: client.updatedAt, source: "client_updated" },
        ...(activityByClient.has(client._id.toString()) ? [activityByClient.get(client._id.toString())] : []),
      ]);
      return {
        ...client,
        ...(extrasByClient.get(client._id.toString()) || {}),
        ...(dashboard ? {} : { workSummary: workByClient.get(client._id.toString()) || EMPTY_WORK_SUMMARY() }),
        latestActivityAt: activity?.value || client.createdAt,
        latestActivitySource: activity?.source || "client_created",
      };
    });

    let data = enrichedClients;
    if (dashboard) {
      const start = new Date(req.query.monthStart);
      const end = new Date(req.query.monthEnd);
      if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start || end - start > 32 * 86400000) {
        return res.status(400).json({ success: false, message: 'Valid month boundaries required' });
      }
      const active = enrichedClients.filter(client => (client.status || 'active').toLowerCase() === 'active').length;
      const recentBase = [...enrichedClients]
        .sort((a, b) => new Date(b.latestActivityAt || b.createdAt || 0) - new Date(a.latestActivityAt || a.createdAt || 0))
        .slice(0, 6);
      const recentExtras = await clientLeadExtras(recentBase.map((client) => client._id));
      data = {
        total: enrichedClients.length, active, inactive: enrichedClients.length - active,
        callingSheetCount,
        joinedThisMonth: enrichedClients.filter(client => client.createdAt && new Date(client.createdAt) >= start && new Date(client.createdAt) < end).length,
        recentClients: recentBase.map((client) => ({
          ...client,
          ...(recentExtras.get(client._id.toString()) || {}),
        })),
      };
    }
    res.json({
      message: "Clients fetched successfully",
      data,
      ...(!dashboard ? { categoryConfig: leadCategoryConfig() } : {}),
      success: true,
      error: false,
    });
  } catch (err) {
    res.status(400).json({
      message: err.message || err,
      error: true,
      success: false,
    });
  }
}

module.exports = (req, res) => getAdminClients(req, res);
module.exports.dashboard = (req, res) => getAdminClients(req, res, true);

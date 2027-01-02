const userModel = require('../../models/userModel');
const { assertSwitchableOrder, buildOrderCreditSummary, executePackageSwitch } = require('../../helpers/packageSwitchService');
const { createNotification } = require('../../helpers/notificationService');
const { sendPackageSwitchedEmail } = require('../../helpers/emailService');

const requireAdmin = async (req, res) => {
  const adminUser = await userModel.findById(req.userId).select('roles');
  if (req.userRole !== 'admin' || !adminUser?.roles?.includes('admin')) {
    res.status(403).json({ message: 'Forbidden', error: true, success: false });
    return false;
  }
  return true;
};

const getSwitchPackagePreview = async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const order = await assertSwitchableOrder(req.params.orderId);
    const summary = await buildOrderCreditSummary(order);
    return res.status(200).json({
      success: true,
      error: false,
      data: summary,
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      error: true,
      message: error.message || 'Could not load switch preview',
    });
  }
};

const switchPackageOrder = async (req, res) => {
  try {
    if (!(await requireAdmin(req, res))) return;
    const result = await executePackageSwitch({
      orderId: req.params.orderId,
      body: req.body || {},
      actorId: req.userId,
    });

    if (!result.reused && result.client && result.summary) {
      const { oldPackageName, newPackageName, creditApplied, balanceDue, refundTotal, refunds, switchedAt, reason } = result.summary;
      const parts = [`${oldPackageName} switched to ${newPackageName}.`];
      if (creditApplied > 0) parts.push(`₹${creditApplied.toLocaleString('en-IN')} credited as advance.`);
      if (balanceDue > 0) parts.push(`Balance due: ₹${balanceDue.toLocaleString('en-IN')}.`);
      if (refundTotal > 0) parts.push(`Excess settled: ₹${refundTotal.toLocaleString('en-IN')}.`);

      await createNotification({
        userId: result.client._id,
        title: 'Package Switched',
        message: parts.join(' '),
        type: 'order',
        link: result.newOrder?.isServicePlan ? `/plan/${result.newOrder._id}` : `/order-detail/${result.newOrder._id}`,
        metadata: {
          oldOrderId: String(result.oldOrder._id),
          newOrderId: String(result.newOrder._id),
          oldPackageName,
          newPackageName,
          creditApplied,
          balanceDue,
          refundTotal,
          switchedAt,
        },
      }).catch((err) => console.error('[switchPackage notification]', err.message));

      sendPackageSwitchedEmail(result.client, {
        oldPackageName,
        newPackageName,
        newTotalAmount: result.summary.newTotalAmount,
        creditApplied,
        balanceDue,
        refunds,
        switchedAt,
        reason,
      }).catch((err) => console.error('[switchPackage email]', err.message));
    }

    return res.status(result.reused ? 200 : 201).json({
      success: true,
      error: false,
      message: 'Package switched successfully',
      data: {
        oldOrder: result.oldOrder,
        newOrder: result.newOrder,
        summary: result.summary,
      },
    });
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      success: false,
      error: true,
      message: error.message || 'Failed to switch package',
    });
  }
};

module.exports = {
  getSwitchPackagePreview,
  switchPackageOrder,
};

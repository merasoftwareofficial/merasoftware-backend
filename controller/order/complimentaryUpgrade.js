const { startUpgrade, completeUpgrade } = require("../../helpers/complimentaryUpgrade");

const reply = (res, status, message, extra = {}) => (
  res.status(status).json({ message, error: status >= 400, success: status < 400, ...extra })
);

const startUpgradeController = async (req, res) => {
  try {
    if (req.userRole !== "admin") return reply(res, 403, "Forbidden");
    const { upgrade, mailPrepared } = await startUpgrade(req.params.orderId, req.body || {}, req.userId);
    return reply(res, 201, "Complimentary upgrade started", { data: { upgrade, mailPrepared } });
  } catch (error) {
    if (!error.status) console.error("Error starting complimentary upgrade:", error);
    return reply(res, error.status || 400, error.message || "Failed to start complimentary upgrade");
  }
};

const completeUpgradeController = async (req, res) => {
  try {
    if (req.userRole !== "admin") return reply(res, 403, "Forbidden");
    const { upgrade, mailPrepared } = await completeUpgrade(req.params.orderId, req.params.upgradeId, req.userId);
    return reply(res, 200, "Complimentary upgrade completed", { data: { upgrade, mailPrepared } });
  } catch (error) {
    if (!error.status) console.error("Error completing complimentary upgrade:", error);
    return reply(res, error.status || 400, error.message || "Failed to complete complimentary upgrade");
  }
};

module.exports = { startUpgradeController, completeUpgradeController };

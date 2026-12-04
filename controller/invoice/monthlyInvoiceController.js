const {
  markInvoicePaidAndResumePlan,
} = require("../../helpers/invoiceLifecycle");
const transactionModel = require("../../models/transactionModel");
const monthlyInvoiceModel = require("../../models/monthlyInvoiceModel");
const invoiceModel = require("../../models/invoiceModel");
const orderModel = require("../../models/orderProductModel");
const {
  generateMonthlyInvoicePdf,
  sendMonthlyInvoiceEmail,
  prepareTemplatedMail,
} = require("../../helpers/emailService");
const mongoose = require("mongoose");
const { ADMIN_PAYMENT_METHODS, preparePaymentEvidence } = require("../../helpers/paymentEvidence");
const { markProjectInvoicePaid } = require("../../helpers/paymentRecording");
const { settleServiceCycle } = require("../../helpers/serviceCycleSettlement");



const requireAdmin = (req, res) => {
  if (req.userRole !== "admin") {
    res.status(403).json({
      message: "Forbidden",
      error: true,
      success: false,
    });
    return false;
  }

  return true;
};

const { parseAdminPaymentDate } = require("../../helpers/paymentDueDate");

const markInvoiceAsPaid = async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;

    const { invoiceId } = req.params;
    const { paymentMethod, transactionReference, paymentDetails, internalNote, paymentDate } = req.body || {};
    if (!ADMIN_PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({ message: "Valid payment method is required", success: false, error: true });
    }

    const planInvoice = mongoose.Types.ObjectId.isValid(invoiceId)
      ? await invoiceModel.findById(invoiceId)
      : null;
    if (planInvoice) {
      if (planInvoice.status === "cancelled") {
        return res.status(400).json({ message: "Cancelled invoice cannot be marked as paid", success: false, error: true });
      }
      if (planInvoice.status === "paid") {
        return res.status(400).json({ message: "Invoice is already paid", success: false, error: true });
      }
      const order = await orderModel.findById(planInvoice.orderId);
      const paidAt = parseAdminPaymentDate(paymentDate, { minDate: order?.createdAt || planInvoice.invoiceDate });
      const preparedEvidence = await preparePaymentEvidence({
        paymentMethod,
        reference: transactionReference,
        details: paymentDetails || {},
        capturedVia: "admin",
      });
      const dueNow = Math.max(0, Number(planInvoice.amount || 0) - Number(planInvoice.amountPaid || 0));
      let settledInvoice = null;
      let settledTransaction = null;
      await mongoose.connection.transaction(async (session) => {
        const freshInvoice = await invoiceModel.findById(planInvoice._id).session(session);
        const resPay = await markProjectInvoicePaid({
          invoice: freshInvoice,
          customerId: freshInvoice.userId,
          paymentMethod,
          transactionReference,
          paymentDetails: paymentDetails || {},
          notes: typeof internalNote === "string" ? internalNote.trim() : internalNote,
          actorId: req.userId,
          amount: dueNow,
          preparedEvidence,
          session,
          paidAt,
        });
        settledInvoice = resPay.invoice;
        settledTransaction = resPay.transaction;
      });
      const settledOrder = order?.isServicePlan
        ? await settleServiceCycle({ orderId: order._id, invoice: settledInvoice })
        : order;
      const planResumed = Boolean(settledOrder?.servicePlanStatus === "active");
      return res.status(200).json({
        message: planResumed ? "Invoice marked as paid and plan resumed" : "Invoice marked as paid",
        success: true,
        error: false,
        data: {
          invoice: settledInvoice,
          transaction: settledTransaction,
          order: settledOrder,
          planResumed,
        },
      });
    }

    const paidAt = parseAdminPaymentDate(paymentDate);

    const result = await markInvoicePaidAndResumePlan({
      invoiceId,
      paymentMethod,
      transactionReference,
      paymentDetails: paymentDetails || {},
      markedPaidBy: req.userId,
      internalNote: typeof internalNote === "string" ? internalNote.trim() : internalNote,
      paidAt,
    });

    return res.status(200).json({
      message: result.planResumed
        ? "Invoice marked as paid and plan resumed"
        : "Invoice marked as paid",
      success: true,
      error: false,
      data: {
        invoice: result.invoice,
        transaction: result.transaction,
        order: result.order,
        planResumed: result.planResumed,
      },
    });
  } catch (error) {
    console.error("Error marking invoice as paid:", error);
    return res.status(error.statusCode || 500).json({
      message: error.message || "Failed to mark invoice as paid",
      success: false,
      error: true,
    });
  }
};

const findPaymentRecord = async ({ customerId, recordType, recordId }) => {
  if (!mongoose.Types.ObjectId.isValid(customerId) || !mongoose.Types.ObjectId.isValid(recordId)) {
    const error = new Error("Valid customerId and recordId are required");
    error.statusCode = 400;
    throw error;
  }

  if (recordType === "transaction") {
    const transaction = await transactionModel
      .findOne({ _id: recordId, userId: customerId })
      .populate("userId", "name email walletBalance")
      .populate("productId", "serviceName category")
      .populate("verifiedBy", "name email")
      .populate("rejectedBy", "name email")
      .populate({
        path: "orderId",
        select: "productId totalPrice price status projectProgress servicePlanSnapshot salesPackage projectSnapshot serviceNextBillingDate createdAt",
        populate: { path: "productId", select: "serviceName category" },
      })
      .populate({
        path: "invoiceId",
        populate: [
          { path: "userId", select: "name email walletBalance" },
          {
            path: "orderId",
            select: "productId totalPrice price status projectProgress servicePlanSnapshot salesPackage projectSnapshot serviceNextBillingDate createdAt",
            populate: { path: "productId", select: "serviceName category" },
          },
          { path: "markedPaidBy", select: "name email" },
        ],
      });

    return {
      recordType,
      transaction,
      invoice: transaction?.invoiceId || null,
    };
  }

  if (recordType === "invoice") {
    const invoice = await monthlyInvoiceModel
      .findOne({ _id: recordId, userId: customerId })
      .populate("userId", "name email walletBalance")
      .populate({
        path: "orderId",
        select: "productId totalPrice price status projectProgress servicePlanSnapshot salesPackage projectSnapshot serviceNextBillingDate createdAt",
        populate: { path: "productId", select: "serviceName category" },
      })
      .populate("markedPaidBy", "name email");

    const transaction = invoice
      ? await transactionModel
          .findOne({ invoiceId: invoice._id, userId: customerId })
          .populate("userId", "name email walletBalance")
          .populate("productId", "serviceName category")
          .populate("verifiedBy", "name email")
          .populate("rejectedBy", "name email")
          .populate({
            path: "orderId",
            select: "productId totalPrice price status projectProgress servicePlanSnapshot salesPackage projectSnapshot serviceNextBillingDate createdAt",
            populate: { path: "productId", select: "serviceName category" },
          })
      : null;

    return {
      recordType,
      transaction,
      invoice,
    };
  }

  const error = new Error("Invalid payment record type");
  error.statusCode = 400;
  throw error;
};

const getPaymentRecordDetail = async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;

    const { customerId, recordType, recordId } = req.params;
    const record = await findPaymentRecord({ customerId, recordType, recordId });

    if (!record.transaction && !record.invoice) {
      return res.status(404).json({
        message: "Payment record not found",
        success: false,
        error: true,
      });
    }

    return res.status(200).json({
      message: "Payment record fetched successfully",
      success: true,
      error: false,
      data: record,
    });
  } catch (error) {
    console.error("Error fetching payment record detail:", error);
    return res.status(error.statusCode || 500).json({
      message: error.message || "Failed to fetch payment record",
      success: false,
      error: true,
    });
  }
};

const resolveInvoiceForAction = async ({ customerId, recordType, recordId }) => {
  const record = await findPaymentRecord({ customerId, recordType, recordId });
  const invoice = record.invoice;

  if (!invoice) {
    const error = new Error("This payment record does not have a linked invoice");
    error.statusCode = 400;
    throw error;
  }

  return { ...record, invoice };
};

const downloadPaymentRecordInvoice = async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;

    const { customerId, recordType, recordId } = req.params;
    const { invoice } = await resolveInvoiceForAction({ customerId, recordType, recordId });
    const invoicePdf = await generateMonthlyInvoicePdf(invoice.userId, invoice.orderId, invoice);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=Invoice-${invoice.invoiceNumber || invoice._id}.pdf`
    );
    return res.send(invoicePdf);
  } catch (error) {
    console.error("Error downloading payment record invoice:", error);
    return res.status(error.statusCode || 500).json({
      message: error.message || "Failed to download invoice",
      success: false,
      error: true,
    });
  }
};

const resendPaymentRecordInvoice = async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;

    const { customerId, recordType, recordId } = req.params;
    const { invoice } = await resolveInvoiceForAction({ customerId, recordType, recordId });
    const invoicePdf = await generateMonthlyInvoicePdf(invoice.userId, invoice.orderId, invoice);
    const sent = await sendMonthlyInvoiceEmail(invoice.userId, invoice.orderId, invoice, invoicePdf);
    await require("../../helpers/actionEvents").invoiceResent(invoice).catch(err => console.error('[action invoice.resent]', err.message));

    if (!sent) {
      throw new Error("Invoice email could not be sent");
    }

    return res.status(200).json({
      message: "Invoice email ready for review",
      success: true,
      error: false,
      data: { invoice },
    });
  } catch (error) {
    console.error("Error resending payment record invoice:", error);
    return res.status(error.statusCode || 500).json({
      message: error.message || "Failed to resend invoice email",
      success: false,
      error: true,
    });
  }
};

const reminderTemplates = {
  gentle: "This is a friendly reminder that your invoice payment is still pending. Please clear the payment at your earliest convenience.",
  overdue: "Your invoice is overdue. Please clear the pending payment to avoid interruption in service processing.",
  final: "This is a final reminder for your pending invoice payment. Please complete the payment as soon as possible.",
};

const sendPaymentRecordReminder = async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;

    const { customerId, recordType, recordId } = req.params;
    const { template = "gentle", message = "" } = req.body || {};
    const { invoice } = await resolveInvoiceForAction({ customerId, recordType, recordId });

    if (!["unpaid", "overdue"].includes(invoice.status)) {
      return res.status(400).json({
        message: "Reminder can only be sent for pending invoices",
        success: false,
        error: true,
      });
    }

    const reminderMessage = String(message || reminderTemplates[template] || reminderTemplates.gentle).trim();
    const user = invoice.userId;
    const order = invoice.orderId;

    if (!user?.email) {
      return res.status(400).json({
        message: "Customer email is not available",
        success: false,
        error: true,
      });
    }

    const invoicePdf = await generateMonthlyInvoicePdf(user, order, invoice);
    // Wording: the "Payment reminder" template (helpers/emailDefinitions.js); the reminder
    // message is one of its details.
    const { error, suppressed, handledByActionRule } = await prepareTemplatedMail("invoice.reminder", invoice, reminderMessage, invoicePdf);
    await require("../../helpers/actionEvents").invoiceManualReminder(invoice).catch(err => console.error('[action invoice.manual_reminder]', err.message));

    if (suppressed && !handledByActionRule) throw new Error("Email is disabled for this action");
    if (error) {
      console.error("Error sending payment reminder email:", error);
      throw new Error("Payment reminder could not be sent");
    }

    // Reminder counters change only after an approved mail is delivered.

    return res.status(200).json({
      message: "Payment reminder ready for review",
      success: true,
      error: false,
      data: { invoice },
    });
  } catch (error) {
    console.error("Error sending payment record reminder:", error);
    return res.status(error.statusCode || 500).json({
      message: error.message || "Failed to send payment reminder",
      success: false,
      error: true,
    });
  }
};

module.exports = {
  markInvoiceAsPaid,
  getPaymentRecordDetail,
  downloadPaymentRecordInvoice,
  resendPaymentRecordInvoice,
  sendPaymentRecordReminder,
};

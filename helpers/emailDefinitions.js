// Every email action's built-in template, in one place: its original wording, the details
// (variables) an editor may insert with a label, hint and sample, its sections (blocks), and
// build(), which turns the action's business data into those values. emailTemplates.js copies
// the wording once into the database as the action's editable "Standard" template; the copy
// here stays the original for "Reset to original". Values are strings; an empty value drops
// its whole line from the mail (emailMarkup.render), so optional details need no logic here.
const { formatIndiaDate, formatIndiaDateTime } = require('./dateTime');
const { getOrderDisplayName, getOrderCategory } = require('./orderPresentation');
const { tableBlock, listBlock, escapeHtml } = require('./emailMarkup');
const { hasConfirmedName } = require('./leadName');
const { resolveGraceMessageValues } = require('./paymentDueDate');

// Only the fallback: mail to the admins goes where they saved it in Admin → Settings (helpers/teamContacts.js;
// emailController.js prepareMail sets the recipients of every admin action).
const ADMIN_EMAILS = require('./teamContacts').TEAM_FALLBACK_EMAILS;
const money = value => `₹${Number(value || 0).toLocaleString('en-IN')}`;
const text = value => (value === undefined || value === null ? '' : String(value));
const day = (value, options) => (value ? formatIndiaDate(value, options) : '');
const moment = value => (value ? formatIndiaDateTime(value) : '');
const link = (base, path) => (base ? `${String(base).replace(/\/+$/, '')}${path}` : '');
const adminLink = path => link(process.env.ADMIN_DASHBOARD_URL, path);
const list = value => (Array.isArray(value) ? value : [value]).filter(Boolean);
const lines = (...rows) => rows.join('\n');
const detail = (label, sample, hint) => ({ label, sample, ...(hint ? { hint } : {}) });
const SIGN_OFF = ['Best regards,', 'Mera Software Team'];
const SYSTEM_SIGN_OFF = ['Best regards,', 'System Notification'];
const REFUND_METHODS = { wallet: 'Wallet', upi: 'UPI', cash: 'Cash', bank_transfer: 'Bank Transfer', cheque: 'Cheque', bonus: 'Bonus', combined: 'Combined', demo: 'Demo Credit' };

function formatRefundDetail(entry) {
  if (entry.method === 'wallet') return 'Credited to your wallet';
  if (entry.method === 'cash') return entry.referenceId ? `Note: ${entry.referenceId}` : 'Paid in cash';
  if (entry.method === 'bank_transfer') {
    const mode = entry.paymentDetails?.transferMode ? `${String(entry.paymentDetails.transferMode).toUpperCase()} ` : '';
    return `${mode}Reference: ${entry.referenceId || 'N/A'}`;
  }
  if (entry.method === 'cheque') {
    const bank = entry.paymentDetails?.chequeBankName ? ` (${entry.paymentDetails.chequeBankName})` : '';
    return `Cheque #${entry.referenceId || 'N/A'}${bank}`;
  }
  return `Reference: ${entry.referenceId || 'N/A'}`;
}

function refundTable(refunds) {
  const rows = refunds.map(entry => [
    REFUND_METHODS[entry.method] || entry.method || 'Refund',
    money(entry.amount),
    formatRefundDetail(entry),
  ]);
  const total = refunds.reduce((sum, entry) => sum + Number(entry.amount || 0), 0);
  return tableBlock('Refund Details', rows, ['Total Refunded', money(total), '']);
}
/** An instruction list, or the line the old mail showed when there were none. */
const instructionList = (title, instructions) => listBlock(title, (instructions || []).map(item => text(item?.text)).filter(Boolean).concat(instructions?.length ? [] : ['No instructions provided']));
/** The [[Text||URL]] buttons admins type in project messages, as plain "Text: URL". */
const plainButtons = message => text(message).replace(/\[\[(.+?)\|\|(.+?)\]\]/g, (_, label, url) => {
  const target = url.trim();
  return `${label.trim()}: ${/^https?:\/\//.test(target) ? target : `https://${target}`}`;
});
// Update requests belong to a plan or a client project; both name themselves the same way.
const planName = updateRequest => getOrderDisplayName(updateRequest?.updatePlanId, 'Website plan');
// The category name frozen on the project (helpers/projectCategories.js); plans fall back to their key.
const category = order => order?.projectSnapshot?.categoryLabel || getOrderCategory(order, 'Service').split('_').join(' ');
const planType = product => (product?.isMonthlyLimitedPlan ? 'Monthly Limited Plan' : product?.isMonthlyRenewablePlan ? 'Yearly Renewable Plan' : 'Regular Update Plan');

// Details several actions share; the same key always means the same thing.
const NAME = detail('Customer name', 'Ravi Kumar', 'Filled with the customer’s name when the mail is prepared');
const CUSTOMER_NAME = detail('Customer name', 'Ravi Kumar');
const CUSTOMER_EMAIL = detail('Customer email', 'ravi@example.com');
const PLAN = detail('Plan name', 'Website Care Plan');
const PRODUCT = detail('Product or project name', 'Business Website');
const DEVELOPER = detail('Developer name', 'Aman Singh');
const PROJECT = detail('Project name', 'Business Website');
const INVOICE_NUMBER = detail('Invoice number', 'INV-1001');
// The customer's own project page, the same address the project update mail links to.
const projectPage = order => link(process.env.FORNTEND_URL, `/project-details/${order?._id}`);
// The customer's invoice in the portal (view and download). WhatsApp can't carry the PDF, so every
// invoice message links here and email still attaches the PDF (owner decision 5 Nov 2026).
const invoicePage = invoice => (invoice?._id ? link(process.env.FORNTEND_URL, `/invoice-detail/${invoice._id}`) : '');
const INVOICE_LINK = detail('Invoice link', 'https://app.merasoftware.com/invoice-detail/123', 'The invoice in the customer portal, to view or download');
const invoiceLinks = invoice => (invoicePage(invoice) ? [invoicePage(invoice)] : []);
const GRACE_VARIABLES = {
  graceDays: detail('Grace days', '7', 'Unpaid grace days from the package/plan (0 if none)'),
  graceEndDate: detail('Grace end date', '22 Dec 2026', 'Due date plus grace days'),
};
const graceValues = (order, invoice = null, dueDate = null) => resolveGraceMessageValues({
  order,
  invoice,
  dueDate: dueDate || invoice?.dueDate || order?.installments?.find(item => item?.paymentStatus !== 'paid')?.dueDate || order?.serviceNextBillingDate || null,
  formatDate: day,
});
const UPGRADE_LINK = detail('Upgrade page link', 'https://app.merasoftware.com/project-details/123/upgrades/456', 'Direct link to this complimentary upgrade page');
const WORK_TYPE_VAR = detail('Work type', 'UI & Backend', 'UI, Backend, or UI & Backend');
const UPGRADE_SERVICES_VAR = detail('Services included', '• Faster loading\n• New header', 'Line-by-line list of upgrade services');
const UPGRADE_DURATION_VAR = detail('Duration', '2h 15m', 'Total time taken to complete the upgrade');
const UPGRADE_DUE_DATE_VAR = detail('Expected completion date', '3 Jan 2027', 'Target completion date when set');
const UPGRADE_REMAINING_DAYS_VAR = detail('Remaining days', '5 days', 'Days remaining until target completion date');
const UPGRADE_WORK_TYPE_LABELS = { ui: 'UI', backend: 'Backend', ui_and_backend: 'UI & Backend' };
function formatUpgradeDuration(startedAt, completedAt) {
  if (!startedAt || !completedAt) return '';
  const mins = Math.max(0, Math.floor((new Date(completedAt).getTime() - new Date(startedAt).getTime()) / 60000));
  if (mins < 1) return 'Less than a minute';
  const days = Math.floor(mins / (60 * 24));
  const hours = Math.floor((mins % (60 * 24)) / 60);
  const rem = mins % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (rem > 0 && days === 0) parts.push(`${rem}m`);
  return parts.join(' ') || 'Less than a minute';
}
function upgradeMail(user, order, upgrade = null) {
  if (!user?.email && !user?.phone) return null;
  const upgradeLink = upgrade?._id
    ? link(process.env.FORNTEND_URL, `/project-details/${order._id}/upgrades/${upgrade._id}`)
    : projectPage(order);
  const workType = UPGRADE_WORK_TYPE_LABELS[upgrade?.workType] || 'UI & Backend';
  const services = Array.isArray(upgrade?.services) ? upgrade.services.map(line => `• ${String(line || '').replace(/\*\*/g, '')}`).join('\n') : '';
  const duration = upgrade?.completedAt ? formatUpgradeDuration(upgrade.startedAt, upgrade.completedAt) : '';
  const dueDate = upgrade?.expectedCompletionDate ? day(upgrade.expectedCompletionDate) : '';
  const remainingDays = upgrade?.status !== 'completed' && upgrade?.expectedCompletionDate
    ? (() => {
        const left = Math.max(0, Math.ceil((new Date(upgrade.expectedCompletionDate).getTime() - Date.now()) / 86400000));
        return `${left} ${left === 1 ? 'day' : 'days'}`;
      })()
    : '';
  return {
    to: user.email ? [user.email] : [],
    phone: user.phone,
    values: { name: text(user.name), project: getOrderDisplayName(order, 'project'), workType, services, duration, dueDate, remainingDays, link: upgradeLink },
  };
}
// How a project is paid, in one sentence (free, one-time or installments): the project-created mail and the
// package purchase mail say it the same way.
function projectPaymentPlan(order) {
  const total = Number(order.totalAmount || order.price || 0);
  if (total === 0) return 'This project is FREE — nothing is due.';
  const installments = Array.isArray(order.installments) ? order.installments : [];
  if (order.isPartialPayment && installments.length) return `Payable in ${installments.length} installments: ${installments.map(item => money(item.amount)).join(' + ')}.`;
  return `One-time payment of ${money(total)}.`;
}

const definitions = {
  // --- Leads ------------------------------------------------------------------------------
  'lead.created': {
    subject: 'Welcome to Mera Software',
    text: lines('Hello {{name}},', '', 'Thank you for connecting with us. Our team will contact you to discuss your requirements.', '', ...SIGN_OFF),
    variables: { name: detail('Lead name', 'Ravi Kumar', 'Filled with the lead’s name from the lead form') },
    blocks: {},
    build(name, email) {
      return email ? { to: [email], values: { name: text(name) } } : null;
    },
  },
  // A proposal added to a lead (controller/lead/uploadProposal.js). A phone-only lead gets this same
  // text on WhatsApp (helpers/leadProposalMessage.js).
  'lead.proposal': {
    subject: 'Your proposal from Mera Software',
    text: lines('Hello {{name}},', '', 'We have prepared a proposal for you.', '', '**Amount:** {{amount}}', '', '**View your proposal:** {{link}}', '', 'Please reply here if you have any questions.', '', ...SIGN_OFF),
    variables: {
      name: detail('Lead name', 'Ravi Kumar'),
      amount: detail('Proposal amount', '₹25,000', 'The line is left out when no amount was given'),
      link: detail('Proposal link', 'https://drive.google.com/uc?id=sample'),
    },
    blocks: {},
    build(lead, proposal) {
      if (!lead.email) return null;
      const amount = proposal.amount === null || proposal.amount === undefined ? '' : `₹${Number(proposal.amount).toLocaleString('en-IN')}`;
      return { to: [lead.email], requiredLinks: [proposal.downloadLink], values: { name: text(hasConfirmedName(lead) ? lead.name : ''), amount, link: proposal.downloadLink } };
    },
  },
  // The last message to a Negative lead (helpers/finalMessage.js). No name: a Negative lead may have none.
  'lead.finalMessage': {
    subject: 'Your free website offer',
    text: lines('Hello ਜੀ,', '', 'ਤੁਹਾਡੇ ਵੱਲੋਂ response ਨਾ ਮਿਲਣ ਕਰਕੇ, ਤੁਹਾਡਾ "Online Digital Presence with Free Website" ਵਾਲਾ offer ਅਗਲੇ {{timeLimit}} ਵਿੱਚ close ਕੀਤਾ ਜਾ ਰਿਹਾ ਹੈ।', '', 'ਆਪਣਾ free website offer secure/resume ਕਰਨ ਲਈ ਕਿਰਪਾ ਕਰਕੇ ਹੁਣੇ reply ਕਰੋ।', '', 'Regards,', '', 'Mera Software'),
    variables: { timeLimit: detail('Time limit', '24 hours', 'The time set in Communication → Final Message; the wait follows the same setting') },
    blocks: {},
    build(lead, email, hours, options = {}) {
      return { to: email ? [email] : [], phone: lead.phone, dedupeKey: options.dedupeKey, values: { timeLimit: `${hours} hours` } };
    },
  },
  'lead.finalMessageExpired': {
    subject: 'Your offer has ended',
    text: lines('Your offer period has ended, and your offer is now closed.', '', 'If you need digital marketing or website-related services in the future, please visit www.merasoftware.com.'),
    variables: {},
    blocks: {},
  },
  // Send message on a lead's page (helpers/leadMessage.js): any lead, any stage. Only the name, so its templates fit every lead.
  'lead.message': {
    subject: 'A message for you',
    text: lines('Hello {{name}},', '', 'Please reply here if you have any questions.', '', ...SIGN_OFF),
    variables: { name: detail('Lead name', 'Ravi Kumar', 'The line is left out when the lead has no name') },
    blocks: {},
  },
  // A website plan request (controller/lead/planRequest.js): request = { lead, planName, contact, choice, price }.
  'plan.request.admin': {
    subject: 'New plan request - {{plan}}',
    text: lines(
      'Someone asked for a plan on the website. Please call them back.', '',
      '**Plan:** {{plan}}', '**Choice:** {{choice}}', '**Price shown:** {{price}}', '',
      '**Name:** {{customerName}}', '**Email:** {{customerEmail}}', '**Phone:** {{phone}}', '',
      '**Open the lead:** {{leadLink}}', '', ...SYSTEM_SIGN_OFF,
    ),
    variables: {
      plan: PLAN, choice: detail('Chosen options', '20 files × 2 updates a month, every 3 months for 6 months'),
      price: detail('Price shown', '₹4,336 every 3 months (2 payments, ₹8,672 in total)', 'The price the website showed for the choice'),
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, phone: detail('Phone', '+919876543210'),
      leadLink: detail('Lead link', 'https://portal.example.com/admin-panel/leads/123', 'The lead in the admin Leads list'),
    },
    blocks: {},
    build(request) {
      if (!request?.lead) return null;
      return { to: ADMIN_EMAILS, values: {
        plan: text(request.planName), choice: text(request.choice), price: text(request.price),
        customerName: text(request.contact?.name), customerEmail: text(request.contact?.email), phone: text(request.contact?.phone),
        leadLink: adminLink(`/admin-panel/leads/${request.lead._id}`),
      } };
    },
  },
  'plan.request.received': {
    subject: 'We have received your request for {{plan}}',
    text: lines(
      'Hello {{name}},', '',
      'Thank you for your interest in **{{plan}}**.', '',
      '**Your choice:** {{choice}}', '**Price shown:** {{price}}', '',
      'Our team will contact you soon to help you get started. Nothing has been charged.', '', ...SIGN_OFF,
    ),
    variables: {
      name: NAME, plan: PLAN, choice: detail('Chosen options', '20 files × 2 updates a month, every 3 months for 6 months'),
      price: detail('Price shown', '₹4,336 every 3 months (2 payments, ₹8,672 in total)'),
    },
    blocks: {},
    build(request) {
      const email = request?.contact?.email;
      return email ? { to: [email], values: { name: text(request.contact.name), plan: text(request.planName), choice: text(request.choice), price: text(request.price) } } : null;
    },
  },
  sendClientAccountCreatedEmail: {
    subject: 'Welcome to Mera Software — your client account is ready',
    text: lines(
      'Hello {{name}},', '',
      'You have been added as a client of Mera Software. Your client account is ready, and from now on you can follow your projects, payments and updates from one place.', '',
      '**Login email:** {{email}}', '**Login here:** {{loginLink}}', '',
      'If you have any questions, simply reply to this email.', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME,
      email: detail('Login email', 'ravi@example.com', 'The email address the client logs in with'),
      loginLink: detail('Login link', 'https://portal.example.com/login', 'The client portal’s login page'),
    },
    blocks: {},
    build(user) {
      if (!user?.email) return null;
      return { to: [user.email], values: { name: text(user.name), email: user.email, loginLink: link(process.env.FORNTEND_URL, '/login') } };
    },
  },

  // --- Updates ----------------------------------------------------------------------------
  sendUpdateRequestNotification: {
    subject: 'New Website Update Request Submitted',
    text: lines(
      'A customer has submitted a new website update request.', '',
      '**Client:** {{customerName}} ({{customerEmail}})', '**Plan:** {{plan}}', '**Files:** {{files}}', '',
      '{{instructions}}', '',
      'Please log into the admin dashboard to view the complete details and assign a developer.',
      '**View request:** {{requestsLink}}',
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, plan: PLAN,
      files: detail('Files', '2 file(s) uploaded', 'How many files the customer uploaded'),
      requestsLink: detail('Update requests link', 'https://admin.example.com/update-requests', 'The admin dashboard’s update request list'),
    },
    blocks: { instructions: { label: 'Instructions', hint: 'The customer’s instructions as a list', sample: () => listBlock('Instructions', ['Change the banner photo', 'Update the phone number']) } },
    build(updateRequest, adminEmails) {
      const to = list(adminEmails);
      if (!to.length) return null;
      const files = updateRequest?.files?.length;
      return {
        to,
        values: {
          customerName: text(updateRequest?.userId?.name), customerEmail: text(updateRequest?.userId?.email), plan: planName(updateRequest),
          files: files ? `${files} file(s) uploaded` : 'No files uploaded', requestsLink: adminLink('/update-requests'),
        },
        blocks: { instructions: instructionList('Instructions', updateRequest?.instructions) },
      };
    },
  },
  sendUploadDeliveryStuck: {
    subject: 'A client upload needs your retry',
    text: lines(
      'A client’s files could not reach Google Drive after 8 attempts. The files are safe and waiting.', '',
      '**Client:** {{customerName}} ({{customerEmail}})', '**Plan:** {{plan}}', '**Files:** {{files}}', '',
      'Open this client in the admin panel, go to Uploaded Data on this project or plan, and press Retry delivery.',
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, plan: PLAN,
      files: detail('Files', '2 file(s)', 'How many files are waiting'),
    },
    blocks: {},
    build(updateRequest, adminEmails) {
      const to = list(adminEmails);
      if (!to.length) return null;
      return {
        to,
        values: {
          customerName: text(updateRequest?.userId?.name), customerEmail: text(updateRequest?.userId?.email), plan: planName(updateRequest),
          files: `${updateRequest?.files?.length || 0} file(s)`,
        },
      };
    },
  },
  sendUserConfirmation: {
    subject: 'Your Website Update Request Has Been Received',
    text: lines(
      'Hello {{name}},', '',
      'We have received your website update request for your **{{plan}}** plan.', '',
      'Our team will review your request and start working on it as soon as possible. You will receive notifications when there are updates or when your request has been completed.', '',
      'Thank you for your business!', '',
      ...SIGN_OFF,
    ),
    variables: { name: NAME, plan: PLAN },
    blocks: {},
    build(updateRequest) {
      const user = updateRequest?.userId;
      return user?.email ? { to: [user.email], values: { name: text(user.name), plan: planName(updateRequest) } } : null;
    },
  },
  sendDeveloperAssignedNotification: {
    subject: 'A Developer Has Been Assigned to Your Work',
    text: lines(
      'Hello {{name}},', '',
      'We are pleased to inform you that a developer has been assigned to your {{work}}.', '',
      '**Project:** {{project}}', '**Developer:** {{developer}}', '',
      'Your work is now in progress, and you will receive further updates as it proceeds.', '',
      'Thank you for your patience!', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME,
      work: detail('Work type', 'website project', '“website project” or “website update request”'),
      project: detail('Project name', 'Business Website', 'Empty for an update request'),
      developer: DEVELOPER,
    },
    blocks: {},
    build(entity, type = 'update') {
      const user = entity?.userId;
      if (!user?.email) return null;
      const isProject = type === 'project';
      return { to: [user.email], values: {
        name: text(user.name), work: isProject ? 'website project' : 'website update request',
        project: isProject ? getOrderDisplayName(entity, 'Project') : '', developer: text(entity?.assignedDeveloper?.name),
      } };
    },
  },
  sendUpdateCompletedNotification: {
    subject: 'Your Website Update Has Been Completed',
    text: lines(
      'Hello {{name}},', '',
      'We are happy to inform you that your website update request for **{{plan}}** has been completed successfully.', '',
      'Please take some time to review the changes. If you have any questions or need any adjustments, please let us know.', '',
      'Thank you for choosing our service!', '',
      ...SIGN_OFF,
    ),
    variables: { name: NAME, plan: PLAN },
    blocks: {},
    build(updateRequest) {
      const user = updateRequest?.userId;
      return user?.email ? { to: [user.email], values: { name: text(user.name), plan: planName(updateRequest) } } : null;
    },
  },
  sendDeveloperAssignmentEmail: {
    subject: 'New Work Assigned to You',
    text: lines(
      'Hello {{developer}},', '',
      'You have been assigned to work on a {{work}}.', '',
      '**Client:** {{customerName}} ({{customerEmail}})', '**Service:** {{service}}', '',
      '{{instructions}}', '',
      'Please log into your developer dashboard to view the complete details and start working.',
      '**View assignment:** {{dashboardLink}}',
    ),
    variables: {
      developer: DEVELOPER,
      work: detail('Work type', 'website project', '“website project” or “website update request”'),
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL,
      service: detail('Service', 'Business Website'),
      dashboardLink: detail('Developer dashboard link', 'https://developer.example.com/developer-projects'),
    },
    blocks: { instructions: { label: 'Client instructions', hint: 'Only for an update request; left out for a project', sample: () => listBlock('Client Instructions', ['Change the banner photo']) } },
    build(entity, type = 'update') {
      const developer = entity?.assignedDeveloper;
      if (!developer?.email) return null;
      const isProject = type === 'project';
      return {
        to: [developer.email],
        values: {
          developer: text(developer.name), work: isProject ? 'website project' : 'website update request',
          customerName: text(entity?.userId?.name), customerEmail: text(entity?.userId?.email),
          service: isProject ? getOrderDisplayName(entity, 'Project') : planName(entity),
          dashboardLink: link(process.env.DEVELOPER_DASHBOARD_URL, isProject ? '/developer-projects' : '/developer-update-requests'),
        },
        blocks: { instructions: isProject ? listBlock('', []) : instructionList('Client Instructions', entity?.instructions) },
      };
    },
  },

  // --- Orders and plans ---------------------------------------------------------------------
  sendPurchaseConfirmationEmail: {
    subject: 'Thank You for Your Purchase!',
    text: lines(
      'Hello {{name}},', '',
      'Thank you for your purchase! We are excited to confirm your order details.', '',
      '## Order Details',
      '**Product:** {{product}}', '**Category:** {{category}}', '**Quantity:** {{quantity}}',
      '**Original Price:** {{originalPrice}}', '**Coupon Applied:** {{coupon}}', '**Discount:** {{discount}}',
      '**Final Price:** {{finalPrice}}', '**Payment Method:** {{paymentMethod}}', '',
      '**Installment paid now:** {{paidNow}}', '**Remaining amount:** {{remaining}}', '**Total value:** {{totalValue}}', '',
      'We have attached an invoice to this email for your records.', '',
      'If you have any questions about your purchase, please do not hesitate to contact our support team.', '',
      'Thank you for choosing our services!', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME, product: PRODUCT, category: detail('Category', 'Website Development'), quantity: detail('Quantity', '1'),
      originalPrice: detail('Original price', '₹25,000'), coupon: detail('Coupon', 'DIWALI10', '“None” when no coupon was used'),
      discount: detail('Discount', '₹2,500', 'Empty when there is no discount'), finalPrice: detail('Final price', '₹22,500'),
      paymentMethod: detail('Payment method', 'Wallet'),
      paidNow: detail('Installment paid now', '₹11,250', 'Only for an installment plan'),
      remaining: detail('Remaining amount', '₹11,250', 'Only for an installment plan'),
      totalValue: detail('Total value', '₹22,500', 'Only for an installment plan'),
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(order, paymentDetails = {}) {
      const user = order?.userId;
      if (!user?.email) return null;
      const partial = !!order.isPartialPayment;
      return {
        to: [user.email],
        values: {
          name: text(user.name), product: getOrderDisplayName(order), category: category(order), quantity: text(order.quantity),
          originalPrice: money(order.originalPrice || order.price), coupon: text(order.couponApplied || 'None'),
          discount: order.discountAmount > 0 ? money(order.discountAmount) : '', finalPrice: money(order.price),
          paymentMethod: text(paymentDetails?.method || 'Wallet'),
          paidNow: partial ? money(order.paidAmount) : '', remaining: partial ? money(order.remainingAmount) : '', totalValue: partial ? money(order.totalAmount) : '',
          ...graceValues(order),
        },
        attachments: paymentDetails?.invoiceBuffer ? [{ filename: `Invoice-${order._id}.pdf`, content: paymentDetails.invoiceBuffer }] : [],
      };
    },
  },
  sendMonthlyLimitedPlanActivationEmail: {
    subject: '🎉 1 Year Plan Activated - Monthly Limited Update Plan',
    text: lines(
      'Hello {{name}},', '',
      'Congratulations! Your **1 Year Website Update Plan** is now **ACTIVE**.', '',
      '## Your Plan Details',
      '**Plan Name:** {{plan}}', '**Plan Duration:** 1 Year (12 Months)', '**Monthly Updates:** 1 Update Per Month',
      '**Monthly Renewal Cost:** {{monthlyPrice}}', '**Activation Date:** {{activatedOn}}', '',
      '## How Your Auto-Renewal Works',
      '- Your plan will automatically renew every month for the next 12 months',
      '- You will receive 1 website update per month',
      '- Monthly billing of {{monthlyPrice}} will be sent at the end of each month',
      '- Your plan remains active even if payment is pending',
      '- Updates will be processed after payment confirmation', '',
      '## Plan Upgrade Policy',
      'If you wish to **upgrade your plan** to a higher tier, please inform us at least **24 working hours before your next renewal date**. This ensures a smooth transition without any service interruption.', '',
      '## What’s Next?',
      '- Login to your dashboard to submit your monthly update requests',
      '- Track your plan status and remaining days',
      '- View and download your monthly invoices',
      '- Contact us anytime for support or upgrades', '',
      '## Need Help? Contact Us',
      '**Email:** contact@merasoftware.com', '**Phone:** +91 92565 37003', '**Office:** VA Computers, Near New Bus Stand, Majitha, 143601',
      '**UPI:** vacomputers.com@okhdfcbank', '',
      'We have attached your **paid invoice** to this email for your records.', '',
      'Thank you for choosing **VA Computers**! We are committed to providing you with the best service.', '',
      ...SIGN_OFF, 'Your Digital Partner',
    ),
    variables: {
      name: NAME, plan: PLAN,
      monthlyPrice: detail('Monthly renewal cost', '₹3,000'),
      activatedOn: detail('Activation date', '17 October 2026'),
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(order, paymentDetails = {}) {
      const user = order?.userId;
      if (!user?.email) return null;
      return {
        to: [user.email],
        values: {
          name: text(user.name), plan: getOrderDisplayName(order, 'Website Update Plan'),
          monthlyPrice: money(order.productId?.monthlyRenewalPrice || 3000), activatedOn: day(Date.now(), { day: 'numeric', month: 'long', year: 'numeric' }),
          ...graceValues(order),
        },
        attachments: paymentDetails?.invoiceBuffer ? [{ filename: `Invoice-${order._id}.pdf`, content: paymentDetails.invoiceBuffer }] : [],
      };
    },
  },
  sendAdminPurchaseConfirmationEmail: {
    subject: '🛒 New Purchase Confirmed - {{customerName}} - {{product}}',
    text: lines(
      'A new order has been successfully completed!', '',
      '## Customer Information', '**Name:** {{customerName}}', '**Email:** {{customerEmail}}', '',
      '## Order Details', '**Product:** {{product}}', '**Category:** {{category}}', '**Quantity:** {{quantity}}',
      '**Total Amount:** {{total}}', '**Coupon:** {{coupon}}', '**Discount:** {{discount}}', '',
      '## Payment Information', '**Payment Method:** {{paymentMethod}}', '**Transaction ID:** {{transactionId}}',
      '**UPI Reference:** {{upiReference}}', '**Date:** {{paidOn}}', '',
      '**Installment paid now:** {{paidNow}}', '**Remaining amount:** {{remaining}}', '**Total value:** {{totalValue}}', '',
      '**View order:** {{orderLink}}', '',
      'Please verify the order and process accordingly.', '',
      ...SYSTEM_SIGN_OFF,
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, product: PRODUCT, category: detail('Category', 'Website Development'),
      quantity: detail('Quantity', '1'), total: detail('Total amount', '₹22,500'),
      coupon: detail('Coupon', 'DIWALI10', 'Empty when no coupon was used'), discount: detail('Discount', '₹2,500', 'Empty when there is no discount'),
      paymentMethod: detail('Payment method', 'UPI'), transactionId: detail('Transaction ID', 'TXN-1001'),
      upiReference: detail('UPI reference', 'UPI123456', 'Empty when not paid by UPI'), paidOn: detail('Payment date and time', '17 Oct 2026, 11:30 am IST'),
      paidNow: detail('Installment paid now', '₹11,250', 'Only for an installment plan'),
      remaining: detail('Remaining amount', '₹11,250', 'Only for an installment plan'),
      totalValue: detail('Total value', '₹22,500', 'Only for an installment plan'),
      orderLink: detail('Order link', 'https://admin.example.com/orders/123', 'The order in the admin dashboard'),
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(order, paymentDetails = {}) {
      if (!order?.userId || !order?.productId) return null;
      const partial = !!order.isPartialPayment;
      return {
        to: ADMIN_EMAILS,
        values: {
          customerName: text(order.userId.name), customerEmail: text(order.userId.email), product: getOrderDisplayName(order), category: category(order),
          quantity: text(order.quantity), total: money(order.price), coupon: text(order.couponApplied), discount: order.discountAmount ? money(order.discountAmount) : '',
          paymentMethod: text(paymentDetails?.method || 'Unknown'), transactionId: text(paymentDetails?.transactionId),
          upiReference: text(paymentDetails?.upiTransactionId), paidOn: moment(paymentDetails?.date),
          paidNow: partial ? money(order.paidAmount) : '', remaining: partial ? money(order.remainingAmount) : '', totalValue: partial ? money(order.totalAmount) : '',
          orderLink: adminLink(`/orders/${order._id}`),
          ...graceValues(order),
        },
      };
    },
  },
  sendPlanClosureEmailToCustomer: {
    subject: '❌ Your Website Update Plan Has Been Closed',
    text: lines(
      'Hello {{name}},', '',
      'We are writing to inform you that your website update plan has been closed.', '',
      '## Plan Details', '**Plan Name:** {{plan}}', '**Closure Date:** {{closedOn}}', '**Closure Reason:** {{reason}}', '**Status:** CLOSED', '',
      '## Your Data is Safe',
      '- All your previous updates are preserved',
      '- You can view your complete update history anytime',
      '- All files are securely stored in your dashboard',
      '- You can download any previous work you need', '',
      '## Need Help?',
      'If you have any questions about your plan closure or need to reopen your plan, please contact our support team:',
      '**Email:** contact@merasoftware.com', '**Phone:** +91 92565 37003', '',
      'You can log into your dashboard anytime to view your complete update history and access your files.', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME, plan: PLAN, closedOn: detail('Closure date', '17 October 2026'),
      reason: detail('Closure reason', 'Requested by the customer', 'Empty when no reason was given'),
    },
    blocks: {},
    build(order, closureReason, closedDate) {
      const user = order?.userId;
      if (!user?.email) return null;
      return { to: [user.email], values: {
        name: text(user.name), plan: getOrderDisplayName(order, 'Website Update Plan'),
        closedOn: day(closedDate, { day: 'numeric', month: 'long', year: 'numeric' }), reason: text(closureReason),
      } };
    },
  },
  sendPlanClosureEmailToAdmin: {
    subject: '🔔 Plan Closed - {{customerName}} - {{plan}}',
    text: lines(
      'A customer’s update plan has been closed.', '',
      '## Customer Information', '**Name:** {{customerName}}', '**Email:** {{customerEmail}}', '**Customer ID:** {{customerId}}', '',
      '## Plan Information', '**Plan Name:** {{plan}}', '**Plan Type:** {{planType}}', '**Created Date:** {{createdOn}}', '**Closure Date:** {{closedOn}}', '**Status:** CLOSED', '',
      '## Closure Details', '**Reason:** {{reason}}', '**Closed By:** {{closedBy}}', '**Updates Used:** {{updatesUsed}}', '',
      '## Action Items',
      '- Verify closure was intended',
      '- Check if refund is applicable',
      '- Process refund if needed',
      '- Document closure reason in CRM', '',
      'The customer has been notified via email. All plan data and update history has been preserved.', '',
      'This is an automated notification.',
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, customerId: detail('Customer ID', '64f0c0ffee1234567890abcd'),
      plan: PLAN, planType: detail('Plan type', 'Monthly Limited Plan'), createdOn: detail('Created date', '1 Jan 2026'),
      closedOn: detail('Closure date', '17 Oct 2026'), reason: detail('Closure reason', 'Requested by the customer'),
      closedBy: detail('Closed by', 'Admin'), updatesUsed: detail('Updates used', '3/12'),
    },
    blocks: {},
    build(order, closureReason, closedByAdmin, closedDate) {
      if (!order?.userId || !order?.productId) return null;
      return { to: ADMIN_EMAILS, values: {
        customerName: text(order.userId.name), customerEmail: text(order.userId.email), customerId: text(order.userId._id),
        plan: getOrderDisplayName(order, 'Website Update Plan'), planType: planType(order.productId), createdOn: day(order.createdAt), closedOn: day(closedDate),
        reason: text(closureReason), closedBy: text(closedByAdmin), updatesUsed: `${order.updatesUsed || 0}/${order.productId?.updateCount || 'N/A'}`,
      } };
    },
  },

  // --- Payments and wallet ------------------------------------------------------------------
  sendAdminUPIPendingNotification: {
    subject: '⏳ New Order Pending Approval - {{customerName}}',
    text: lines(
      'A new order has been submitted via UPI payment and is waiting for your approval.', '',
      '**Action required:** please verify the payment and approve this order in the admin dashboard.', '',
      '## Customer Information', '**Name:** {{customerName}}', '**Email:** {{customerEmail}}', '',
      '## Order Details', '**Product:** {{product}}', '**Category:** {{category}}', '**Quantity:** {{quantity}}',
      '**Order Amount:** {{total}}', '**Coupon:** {{coupon}}', '**Discount:** {{discount}}', '',
      '**First installment amount:** {{paidNow}}', '**Total order value:** {{totalValue}}', '**Remaining after this payment:** {{remaining}}', '',
      '## Status', '**Order Status:** PENDING APPROVAL', '**Payment Method:** UPI', '**Order Date:** {{orderedOn}}', '',
      '**Review & approve:** {{approveLink}}', '**View order:** {{orderLink}}', '',
      'Once you approve, the customer will receive a purchase confirmation email.', '',
      ...SYSTEM_SIGN_OFF,
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, product: PRODUCT, category: detail('Category', 'Website Development'),
      quantity: detail('Quantity', '1'), total: detail('Order amount', '₹22,500'),
      coupon: detail('Coupon', 'DIWALI10', 'Empty when no coupon was used'), discount: detail('Discount', '₹2,500', 'Empty when there is no discount'),
      paidNow: detail('First installment amount', '₹11,250', 'Only for an installment plan'),
      totalValue: detail('Total order value', '₹22,500', 'Only for an installment plan'),
      remaining: detail('Remaining after this payment', '₹11,250', 'Only for an installment plan'),
      orderedOn: detail('Order date and time', '17 Oct 2026, 11:30 am IST'),
      approveLink: detail('Approval link', 'https://admin.example.com/transactions', 'The transactions page in the admin dashboard'),
      orderLink: detail('Order link', 'https://admin.example.com/orders/123', 'The order in the admin dashboard'),
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(order) {
      if (!order?.userId || !order?.productId) return null;
      const partial = !!order.isPartialPayment;
      return { to: ADMIN_EMAILS, values: {
        customerName: text(order.userId.name), customerEmail: text(order.userId.email), product: getOrderDisplayName(order), category: category(order),
        quantity: text(order.quantity), total: money(order.price), coupon: text(order.couponApplied), discount: order.discountAmount ? money(order.discountAmount) : '',
        paidNow: partial ? money(order.paidAmount) : '', totalValue: partial ? money(order.totalAmount) : '', remaining: partial ? money(order.remainingAmount) : '',
        orderedOn: moment(order.createdAt || new Date()), approveLink: adminLink('/transactions'), orderLink: adminLink(`/orders/${order._id}`),
        ...graceValues(order),
      } };
    },
  },
  sendWalletRechargeConfirmationEmail: {
    subject: 'Wallet Recharge Confirmation',
    text: lines(
      'Hello {{name}},', '',
      'We are pleased to confirm that your wallet has been successfully recharged!', '',
      '## Recharge Details', '**Transaction ID:** {{transactionId}}', '**Amount:** {{amount}}', '**Date:** {{paidOn}}',
      '**Payment Method:** {{paymentMethod}}', '**UPI Reference:** {{upiReference}}', '',
      'Your updated wallet balance is now reflected in your account.', '',
      'If you have any questions about this transaction, please contact our support team.', '',
      'Thank you for choosing our services!', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME, transactionId: detail('Transaction ID', 'TXN-1001'), amount: detail('Amount', '₹5,000'),
      paidOn: detail('Date and time', '17 Oct 2026, 11:30 am IST'), paymentMethod: detail('Payment method', 'UPI'),
      upiReference: detail('UPI reference', 'UPI123456', 'Empty when not paid by UPI'),
    },
    blocks: {},
    build(user, transaction = {}) {
      if (!user?.email) return null;
      return { to: [user.email], values: {
        name: text(user.name), transactionId: text(transaction.transactionId), amount: money(transaction.amount), paidOn: moment(transaction.date),
        paymentMethod: REFUND_METHODS[transaction.paymentMethod] || text(transaction.paymentMethod || 'UPI'), upiReference: text(transaction.upiTransactionId),
      } };
    },
  },
  sendPaymentRejectionEmail: {
    subject: 'Order Payment Rejected',
    text: lines(
      'Hello {{name}},', '',
      'We regret to inform you that your payment for the following order has been rejected.', '',
      '## Order Details', '**Product:** {{product}}', '**Transaction ID:** {{transactionId}}', '**Amount:** {{amount}}', '**Date:** {{paidOn}}', '',
      '**Reason for rejection:** {{reason}}', '',
      'Please make a new payment if you wish to complete your transaction. If you believe this is an error, please contact our support team.', '',
      'Thank you for your understanding.', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME, product: PRODUCT, transactionId: detail('Transaction ID', 'TXN-1001'), amount: detail('Amount', '₹5,000'),
      paidOn: detail('Payment date and time', '17 Oct 2026, 11:30 am IST'), reason: detail('Rejection reason', 'Payment not received', 'Empty when no reason was given'),
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(user, transaction = {}, order, rejectionReason) {
      if (!user?.email) return null;
      return { to: [user.email], values: {
        name: text(user.name), product: order ? getOrderDisplayName(order) : '', transactionId: text(transaction.transactionId),
        amount: money(transaction.amount), paidOn: moment(transaction.date), reason: text(rejectionReason),
        ...graceValues(order),
      } };
    },
  },
  sendWalletRechargeRejectionEmail: {
    subject: 'Wallet Recharge Rejected',
    text: lines(
      'Hello {{name}},', '',
      'We regret to inform you that your wallet recharge transaction has been rejected.', '',
      '## Transaction Details', '**Transaction ID:** {{transactionId}}', '**Amount:** {{amount}}', '**Date:** {{paidOn}}', '',
      '**Reason for rejection:** {{reason}}', '',
      'Please make a new payment if you wish to complete your transaction. If you believe this is an error, please contact our support team.', '',
      'Thank you for your understanding.', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME, transactionId: detail('Transaction ID', 'TXN-1001'), amount: detail('Amount', '₹5,000'),
      paidOn: detail('Payment date and time', '17 Oct 2026, 11:30 am IST'), reason: detail('Rejection reason', 'Payment not received', 'Empty when no reason was given'),
    },
    blocks: {},
    build(user, transaction = {}, rejectionReason) {
      if (!user?.email) return null;
      return { to: [user.email], values: {
        name: text(user.name), transactionId: text(transaction.transactionId), amount: money(transaction.amount),
        paidOn: moment(transaction.date), reason: text(rejectionReason),
      } };
    },
  },

  // --- Projects -----------------------------------------------------------------------------
  sendProjectCreatedEmail: {
    subject: 'Your Project Has Started',
    text: lines(
      'Hello {{name}},', '',
      'We have created your project and work has begun. The details are below.', '',
      '## Project Details',
      '**Project:** {{project}}', '**Price:** {{price}}', '**Offer:** {{offer}}', '**Started On:** {{startedOn}}', '',
      '## Payment',
      '{{paymentPlan}}', '**Received so far:** {{receivedSoFar}}', '**Due now:** {{dueNow}}', '',
      "You can follow your project's progress from your account at any time.", '',
      ...SIGN_OFF,
    ),
    variables: {
      name: detail('Customer name', 'Ravi Kumar'),
      project: PROJECT,
      price: detail('Price', '₹25,000', 'The amount, or FREE'),
      offer: detail('Offer title', 'Diwali Offer', 'Empty when the project has no offer'),
      startedOn: detail('Start date and time', '17 Oct 2026, 11:30 am'),
      paymentPlan: detail('Payment plan', 'Payable in 2 installments: ₹12,500 + ₹12,500.', 'One sentence: free, one-time or installments'),
      receivedSoFar: detail('Amount received', '', 'Empty when nothing is paid yet'),
      dueNow: detail('Amount due now', '₹12,500 (invoice INV-1001)', 'With the invoice number; empty when free or already paid'),
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(user, order, invoice) {
      if (!user?.email) return null;
      const total = Number(order.totalAmount || order.price || 0);
      const isFree = total === 0;
      const paidNow = Number(order.paidAmount || 0);
      const paymentPlan = projectPaymentPlan(order);
      const due = `${money(invoice?.amount ?? total)}${invoice?.invoiceNumber ? ` (invoice ${invoice.invoiceNumber})` : ''}`;
      return { to: [user.email], values: {
        name: user.name || 'Customer', project: getOrderDisplayName(order), price: isFree ? 'FREE' : money(total),
        // The project's own start: its creation date, which an admin may back-date (adminCreateProjectOrder.js billingDate).
        offer: order.projectSnapshot?.offer?.title || '', startedOn: formatIndiaDateTime(order.createdAt || Date.now()), paymentPlan,
        receivedSoFar: !isFree && paidNow > 0 ? money(paidNow) : '', dueNow: !isFree && paidNow <= 0 ? due : '',
        ...graceValues(order, invoice),
      } };
    },
  },
  sendProjectCancellationEmail: {
    subject: 'Project Cancelled',
    text: lines(
      'Hello {{name}},', '',
      'Your project has been cancelled. The details are below.', '',
      '## Project Details',
      '**Project:** {{project}}', '**Cancelled On:** {{cancelledOn}}', '**Reason:** {{reason}}', '',
      '{{refundTable}}', '',
      'If you have any questions about this cancellation or the refund, please contact our support team.', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: detail('Customer name', 'Ravi Kumar'),
      project: PROJECT,
      cancelledOn: detail('Cancelled on', '17 Oct 2026, 11:30 am', 'Date and time of the cancellation'),
      reason: detail('Cancellation reason', 'Requirements changed', 'Empty when no reason was given'),
    },
    blocks: {
      refundTable: { label: 'Refund details', hint: 'Table of refunds and their total; left out when nothing was refunded', sample: () => refundTable([{ method: 'wallet', amount: 5000 }, { method: 'upi', amount: 2500, referenceId: 'UPI123456' }]) },
    },
    build(user, order, refunds = [], cancellationReason = '') {
      if (!user?.email) return null;
      return {
        to: [user.email],
        values: { name: user.name || 'Customer', project: getOrderDisplayName(order), cancelledOn: formatIndiaDateTime(Date.now()), reason: cancellationReason || '' },
        blocks: { refundTable: refundTable(refunds) },
      };
    },
  },
  sendPackageSwitchedEmail: {
    subject: 'Package Switched: {{oldPackage}} → {{newPackage}}',
    text: lines(
      'Hello {{name}},', '',
      'Your package has been switched as requested. Here is the updated summary:', '',
      '## Switch Summary',
      '**Previous Package:** {{oldPackage}}',
      '**New Package:** {{newPackage}}',
      '**New Package Total:** {{newTotal}}',
      '**Advance Credited:** {{creditApplied}}',
      '**Balance Due:** {{balanceDue}}',
      '**Switched On:** {{switchedOn}}',
      '**Note:** {{reason}}', '',
      '{{refundTable}}', '',
      'You can view the updated package and invoices in your client portal.', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: detail('Customer name', 'Ravi Kumar'),
      oldPackage: detail('Previous package', 'Starter Website'),
      newPackage: detail('New package', 'Business Growth Package'),
      newTotal: detail('New package total', '₹3,500'),
      creditApplied: detail('Advance credited from old package', '₹699'),
      balanceDue: detail('Remaining balance due', '₹2,801'),
      switchedOn: detail('Switched on', '02 Jan 2027, 09:30 pm'),
      reason: detail('Switch reason', 'Client requested package upgrade', 'Empty when no reason was given'),
    },
    blocks: {
      refundTable: { label: 'Refund / Wallet details', hint: 'Shown only when a downgrade left excess money to refund or credit to wallet', sample: () => refundTable([{ method: 'wallet', amount: 1500 }]) },
    },
    build(user, summary = {}) {
      if (!user?.email) return null;
      return {
        to: [user.email],
        values: {
          name: user.name || 'Customer',
          oldPackage: summary.oldPackageName || 'Previous Package',
          newPackage: summary.newPackageName || 'New Package',
          newTotal: formatINR(summary.newTotalAmount),
          creditApplied: formatINR(summary.creditApplied),
          balanceDue: formatINR(summary.balanceDue),
          switchedOn: formatIndiaDateTime(summary.switchedAt || Date.now()),
          reason: summary.reason || '',
        },
        blocks: { refundTable: refundTable(summary.refunds || []) },
      };
    },
  },
  sendProjectUpdateEmail: {
    subject: 'Project update: {{project}}',
    text: lines(
      'Hello {{name}},', '',
      'A new update has been added to your project **{{project}}**.', '',
      '**Update:** {{milestone}}',
      '{{message}}', '',
      '**Project progress:** {{progress}}', '',
      'Open your client portal to view your project timeline and details.',
      '{{portal}}', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME, project: PROJECT, milestone: detail('Milestone', 'Home page design'),
      message: detail('Update message', 'The home page is ready for your review.', 'What the developer wrote; links become “Text: URL”'),
      progress: detail('Progress', '60%'), developer: DEVELOPER, portal: detail('Client portal', 'https://portal.example.test/project-details/project'),
    },
    blocks: {},
    build(user, updateData = {}) {
      if (!user?.email && !user?.phone) return null;
      return { to: user.email ? [user.email] : [], phone: user.phone, values: {
        name: text(updateData.clientName || user.name), project: text(updateData.projectName), milestone: text(updateData.checkpointName),
        portal: text(updateData.portalUrl), message: plainButtons(updateData.message), progress: updateData.projectProgress === undefined ? '' : `${updateData.projectProgress}%`, developer: text(updateData.developerName),
      } };
    },
  },
  sendProjectMessageEmail: {
    subject: 'New Message About Your Project: {{project}}',
    text: lines(
      'Hello {{name}},', '',
      'You have received a new message regarding your website project **{{project}}**:', '',
      '{{message}}', '',
      '**Current Progress:** {{progress}} complete', '',
      'To view all messages and updates, please log in to your account dashboard. If you have any questions or need to respond to this message, you can do so through your account or by replying to this email.', '',
      'Thank you for your continued collaboration!', '',
      'Best regards,', '{{developer}}', 'Mera Software Team',
    ),
    variables: {
      name: NAME, project: PROJECT,
      message: detail('Message', 'Please send us your logo.', 'What the developer wrote; links become “Text: URL”'),
      progress: detail('Progress', '60%'), developer: DEVELOPER,
    },
    blocks: {},
    build(user, messageData = {}) {
      if (!user?.email) return null;
      return { to: [user.email], values: {
        name: text(messageData.clientName || user.name), project: text(messageData.projectName), message: plainButtons(messageData.message),
        progress: messageData.projectProgress === undefined ? '' : `${messageData.projectProgress}%`, developer: text(messageData.developerName),
      } };
    },
  },
  // --- Complimentary upgrade: Send Upgrade on a completed project (helpers/complimentaryUpgrade.js).
  // Worded for any product (website, app, software): the project's own name, never "website".
  'project.upgrade.offer': {
    subject: 'A complimentary upgrade for {{project}}',
    text: lines(
      'Hello {{name}},', '',
      'We would like to give your **{{project}}** a complimentary upgrade, free of cost.', '',
      'Reply to this message if you would like us to go ahead.', '',
      '**Your project:** {{link}}', '',
      ...SIGN_OFF,
    ),
    variables: { name: NAME, project: PROJECT, link: UPGRADE_LINK },
    blocks: {},
    build: upgradeMail,
  },
  'project.upgrade.started': {
    subject: 'Your complimentary upgrade has started: {{project}}',
    text: lines(
      'Hello {{name}},', '',
      'We have started a complimentary upgrade for your **{{project}}** ({{workType}}). There is no charge for this work.', '',
      '**What is included:**',
      '{{services}}', '',
      '**Track upgrade & upload data:** {{link}}', '',
      ...SIGN_OFF,
    ),
    replaceUntouched: {
      subject: 'Your complimentary upgrade has started: {{project}}',
      text: lines(
        'Hello {{name}},', '',
        'We have started the complimentary upgrade of your **{{project}}**. There is no charge for this work.', '',
        'We will let you know as soon as it is complete.', '',
        '**Your project:** {{link}}', '',
        ...SIGN_OFF,
      ),
    },
    variables: { name: NAME, project: PROJECT, workType: WORK_TYPE_VAR, services: UPGRADE_SERVICES_VAR, dueDate: UPGRADE_DUE_DATE_VAR, remainingDays: UPGRADE_REMAINING_DAYS_VAR, link: UPGRADE_LINK },
    blocks: {},
    build: upgradeMail,
  },
  'project.upgrade.completed': {
    subject: 'Complimentary upgrade completed: {{project}}',
    text: lines(
      'Hello {{name}},', '',
      'The complimentary upgrade ({{workType}}) of your **{{project}}** is complete ({{duration}}). Please take a look at the new changes.', '',
      '**Completed changes:**',
      '{{services}}', '',
      '**View upgrade details:** {{link}}', '',
      ...SIGN_OFF,
    ),
    replaceUntouched: {
      subject: 'Complimentary upgrade completed: {{project}}',
      text: lines(
        'Hello {{name}},', '',
        'The complimentary upgrade of your **{{project}}** is complete. Please take a look at the new changes.', '',
        'Your complimentary invoice (₹0, no payment due) is on your project page:',
        '{{link}}', '',
        ...SIGN_OFF,
      ),
    },
    variables: { name: NAME, project: PROJECT, workType: WORK_TYPE_VAR, services: UPGRADE_SERVICES_VAR, duration: UPGRADE_DURATION_VAR, link: UPGRADE_LINK },
    blocks: {},
    build: upgradeMail,
  },

  // --- Invoices and renewals ----------------------------------------------------------------
  sendMonthlyInvoiceEmail: {
    subject: '✅ Plan Activated | ⚠️ Bill Pending - Invoice #{{invoiceNumber}}',
    text: lines(
      'Hello {{name}},', '',
      'Hope you are doing well!', '',
      '## Your Plan is Active',
      'Your Website Update Plan has been automatically renewed and is now **ACTIVE**. You can now submit your website update requests for this month!', '',
      '## Payment Pending',
      'However, your monthly bill is still **DUE** and needs to be cleared. You can send website update requests, but your updates will only be processed **after** the bill payment is confirmed.', '',
      '## Billing Details',
      '**Plan:** {{plan}}', '**Billing Period:** {{period}}', '**Invoice Number:** {{invoiceNumber}}', '**Invoice Date:** {{invoiceDate}}',
      '**Amount Due:** {{amount}}', '**Payment Due Date:** {{dueDate}}', '**Status:** PAYMENT PENDING', '',
      '## Plan Benefits (This Month)',
      '- 1 Website Update Request',
      '- Valid for 30 days ({{period}})',
      '- Quick turnaround time', '',
      '## Payment Options',
      '**UPI:** vacomputers.com@okhdfcbank',
      '**Visit our office:** VA Computers, Near New Bus Stand, Majitha, 143601', '',
      '## Payment Instructions',
      '- View or download your invoice: {{invoiceLink}}',
      '- Please make the payment by {{dueDate}}.',
      '- After payment, please share the transaction screenshot with us for faster processing.',
      '- Your update requests will be processed only after payment confirmation.', '',
      '**Note:** If you have already made the payment, please disregard this reminder. Your payment will be confirmed shortly and reflected in your account.', '',
      'For any queries, feel free to contact us!', '',
      'Thank you for your continued business!', '',
      ...SIGN_OFF,
    ),
    variables: {
      name: NAME, plan: PLAN, period: detail('Billing period', '1 Oct 2026 - 31 Oct 2026'), invoiceNumber: INVOICE_NUMBER,
      invoiceDate: detail('Invoice date', '1 Oct 2026'), amount: detail('Amount due', '₹3,000'), dueDate: detail('Payment due date', '8 Oct 2026'),
      invoiceLink: INVOICE_LINK, ...GRACE_VARIABLES,
    },
    blocks: {},
    build(user, order, invoice = {}, invoicePdfBuffer) {
      if (!user?.email) return null;
      return {
        to: [user.email], requiredLinks: invoiceLinks(invoice),
        values: {
          name: text(user.name), plan: getOrderDisplayName(order, 'Website Update Plan'), period: `${day(invoice.renewalPeriodStart)} - ${day(invoice.renewalPeriodEnd)}`,
          invoiceNumber: text(invoice.invoiceNumber), invoiceDate: day(invoice.invoiceDate), amount: money(invoice.amount), dueDate: day(invoice.dueDate),
          invoiceLink: invoicePage(invoice), ...graceValues(order, invoice),
        },
        attachments: invoicePdfBuffer ? [{ filename: `Invoice-${invoice.invoiceNumber}.pdf`, content: invoicePdfBuffer }] : [],
      };
    },
  },
  sendAdminAutoRenewalNotification: {
    subject: '🔔 Monthly Bill Generated - User: {{customerName}}',
    text: lines(
      'Hi Admin,', '',
      'A monthly bill has been generated for a user’s plan.', '',
      '## User Information', '**Name:** {{customerName}}', '**Email:** {{customerEmail}}', '**User ID:** {{customerId}}', '',
      '## Invoice Details', '**Invoice Number:** {{invoiceNumber}}', '**Plan:** {{plan}}', '**Billing Period:** {{period}}',
      '**Renewal Month:** {{renewalMonth}} of 12', '**Amount:** {{amount}}', '**Status:** UNPAID', '**Due Date:** {{dueDate}}', '',
      '## Plan Status', '**Updates Available:** 1 update for this month', '**Yearly Days Remaining:** {{daysRemaining}} days', '**Current Month Expiry:** {{monthExpiry}}', '',
      '**Note:** The user has been notified via email with the invoice PDF attached.', '',
      '**Mark as paid:** {{invoiceLink}}', '**View order:** {{orderLink}}', '',
      ...SYSTEM_SIGN_OFF,
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, customerId: detail('User ID', '64f0c0ffee1234567890abcd'),
      invoiceNumber: INVOICE_NUMBER, plan: PLAN, period: detail('Billing period', '1 Oct 2026 - 31 Oct 2026'),
      renewalMonth: detail('Renewal month', '3'), amount: detail('Amount', '₹3,000'), dueDate: detail('Due date', '8 Oct 2026'),
      daysRemaining: detail('Yearly days remaining', '275'), monthExpiry: detail('Current month expiry', '31 Oct 2026'),
      invoiceLink: detail('Invoice link', 'https://admin.example.com/invoices/123', 'The invoice in the admin dashboard'),
      orderLink: detail('Order link', 'https://admin.example.com/orders/123', 'The order in the admin dashboard'),
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(user, order, invoice = {}) {
      return { to: ADMIN_EMAILS, values: {
        customerName: text(user?.name), customerEmail: text(user?.email), customerId: text(user?._id),
        invoiceNumber: text(invoice.invoiceNumber), plan: getOrderDisplayName(order, 'Website Update Plan'), period: `${day(invoice.renewalPeriodStart)} - ${day(invoice.renewalPeriodEnd)}`,
        renewalMonth: text(invoice.renewalMonth), amount: money(invoice.amount), dueDate: day(invoice.dueDate),
        daysRemaining: text(order?.totalYearlyDaysRemaining), monthExpiry: day(order?.currentMonthExpiryDate),
        invoiceLink: adminLink(`/invoices/${invoice._id}`), orderLink: adminLink(`/orders/${order?._id}`),
        ...graceValues(order, invoice),
      } };
    },
  },
  'invoice.project': {
    subject: 'Project payment summary - {{invoiceNumber}}',
    text: lines('Hello {{name}},', '', 'Your current project payment summary ({{invoiceNumber}}) is ready.', '',
      '**View or download:** {{invoiceLink}}', '', ...SIGN_OFF),
    replaces: [lines('Hello {{name}},', '', 'Your current project payment summary ({{invoiceNumber}}) is attached.', '', ...SIGN_OFF)],
    variables: { name: NAME, invoiceNumber: INVOICE_NUMBER, invoiceLink: INVOICE_LINK, ...GRACE_VARIABLES },
    blocks: {},
    build(invoice, pdf) {
      const user = invoice?.userId;
      if (!user?.email) return null;
      return {
        to: [user.email], requiredLinks: invoiceLinks(invoice),
        values: { name: text(user.name || 'Customer'), invoiceNumber: text(invoice.invoiceNumber), invoiceLink: invoicePage(invoice), ...graceValues(invoice?.orderId, invoice) },
        attachments: pdf ? [{ filename: `${invoice.invoiceNumber}.pdf`, content: pdf }] : [],
      };
    },
  },
  'invoice.reminder': {
    subject: 'Payment reminder - Invoice #{{invoiceNumber}}',
    text: lines(
      'Hello {{name}},', '',
      '{{message}}', '',
      '**Invoice:** {{invoiceNumber}}', '**Amount Due:** {{amount}}', '**Due Date:** {{dueDate}}', '',
      '**View or download your invoice:** {{invoiceLink}}', '',
      'Regards,', 'Mera Software Team',
    ),
    replaces: [lines(
      'Hello {{name}},', '',
      '{{message}}', '',
      '**Invoice:** {{invoiceNumber}}', '**Amount Due:** {{amount}}', '**Due Date:** {{dueDate}}', '',
      'The invoice PDF is attached for your reference.', '',
      'Regards,', 'Mera Software Team',
    )],
    variables: {
      name: NAME,
      message: detail('Reminder message', 'This is a friendly reminder that your invoice payment is still pending.', 'The text the admin chose or typed when sending the reminder'),
      invoiceNumber: INVOICE_NUMBER, amount: detail('Amount due', '₹3,000'), dueDate: detail('Due date', '8 Oct 2026'), invoiceLink: INVOICE_LINK,
      ...GRACE_VARIABLES,
    },
    blocks: {},
    build(invoice, reminderMessage, pdf) {
      const user = invoice?.userId;
      if (!user?.email) return null;
      return {
        to: [user.email], reminderInvoice: invoice._id, requiredLinks: invoiceLinks(invoice),
        values: { name: text(user.name || 'Customer'), message: text(reminderMessage), invoiceNumber: text(invoice.invoiceNumber), amount: money(invoice.amount), dueDate: day(invoice.dueDate), invoiceLink: invoicePage(invoice), ...graceValues(invoice?.orderId, invoice) },
        attachments: pdf ? [{ filename: `Invoice-${invoice.invoiceNumber}.pdf`, content: pdf }] : [],
      };
    },
  },

  // --- Account ------------------------------------------------------------------------------
  // otpUtils.sendOTPEmail does not send mail today; this template is ready for when it does.
  'auth.otp': {
    subject: 'Your Mera Software login code',
    text: lines('Hello {{name}},', '', 'Your one-time login code is **{{otp}}**. It is valid for 5 minutes.', '', 'If you did not try to log in, you can ignore this email.', '', ...SIGN_OFF),
    variables: { name: NAME, otp: detail('Login code', '482913', 'The one-time code; never share it with anyone else') },
    blocks: {},
    build(email, otp, name) {
      return email ? { to: [email], values: { name: text(name), otp: text(otp) } } : null;
    },
  },

  // --- Website ------------------------------------------------------------------------------
  sendContactFormConfirmation: {
    subject: 'Thank You for Contacting Us',
    text: lines(
      'Hello {{name}},', '',
      'Thank you for reaching out to us. We have received your request for account creation.', '',
      'Our team will review your information and contact you shortly to help set up your account.', '',
      'If you have any urgent questions, please feel free to call us directly.', '',
      ...SIGN_OFF,
    ),
    variables: { name: NAME },
    blocks: {},
    build(contactData) {
      return contactData?.email ? { to: [contactData.email], values: { name: text(contactData.name) } } : null;
    },
  },
  sendContactRequestNotification: {
    subject: 'New Account Creation Request',
    text: lines(
      'A new account creation request has been submitted through the contact form.', '',
      '## Contact Details', '**Name:** {{customerName}}', '**Email:** {{customerEmail}}', '**Phone:** {{phone}}', '**Request Type:** Account Creation',
      '**Related Product:** {{product}}', '**Message:** {{message}}', '**Date Submitted:** {{submittedOn}}', '',
      'Please reach out to this customer to complete their account setup process. You can also manage this request from the admin dashboard.',
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, phone: detail('Phone', '+91 98765 43210'),
      product: detail('Related product', 'None'), message: detail('Message', 'I need a website for my shop.'),
      submittedOn: detail('Date submitted', '17 Oct 2026, 11:30 am IST'),
    },
    blocks: {},
    build(contactData = {}, adminEmails) {
      const to = list(adminEmails);
      if (!to.length) return null;
      return { to, values: {
        customerName: text(contactData.name), customerEmail: text(contactData.email), phone: text(contactData.phone),
        product: text(contactData.productId || 'None'), message: text(contactData.message), submittedOn: moment(Date.now()),
      } };
    },
  },
  sendCallbackConfirmation: {
    subject: 'Thank You for Your Callback Request',
    text: lines(
      'Hello {{name}},', '',
      'Thank you for requesting a callback from Mera Software.', '',
      'We have received your request and our team will contact you within 24 hours to discuss your requirements.', '',
      ...SIGN_OFF,
    ),
    variables: { name: NAME },
    blocks: {},
    build(callbackData) {
      return callbackData?.email ? { to: [callbackData.email], values: { name: text(callbackData.name) } } : null;
    },
  },
  sendCallbackRequestNotification: {
    subject: 'New Callback Request',
    text: lines(
      'A new callback request has been submitted.', '',
      '## Customer Details', '**Name:** {{customerName}}', '**Email:** {{customerEmail}}', '**Phone:** {{phone}}',
      '**Interested In:** {{interest}}', '**Date Submitted:** {{submittedOn}}', '',
      '**Action required:** please contact this customer within 24 hours.', '',
      'You can reach out to them via email or phone to discuss their requirements.',
    ),
    variables: {
      customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, phone: detail('Phone', '+91 98765 43210'),
      interest: detail('Interested in', 'Business Website', '“General Inquiry” when the customer left it empty'),
      submittedOn: detail('Date submitted', '17 Oct 2026, 11:30 am IST'),
    },
    blocks: {},
    build(callbackData = {}, adminEmails) {
      const to = list(adminEmails);
      if (!to.length) return null;
      return { to, values: {
        customerName: text(callbackData.name), customerEmail: text(callbackData.email), phone: text(callbackData.phone),
        interest: text(callbackData.message || 'General Inquiry'), submittedOn: moment(Date.now()),
      } };
    },
  },
  // Prepared by the website through POST /website-drafts (routes/emailControl.js), which fills
  // the values; the link also stays a required link, so it can never be edited out.
  'website.subscription.confirm': {
    subject: 'Confirm your Mera Software updates',
    text: lines(
      'Please confirm that you want updates from Mera Software.', '',
      '**Topics:** {{topics}}', '',
      '**Yes, send me updates:** {{link}}', '',
      'If you did not ask for this, ignore this email — nothing will be sent to you.',
    ),
    variables: {
      topics: detail('Topics', 'SEO and offers', 'The topics the reader chose'),
      link: detail('Confirmation link', 'https://www.merasoftware.com/subscribe/confirm?token=sample', 'Always added to the mail, even if removed here'),
    },
    blocks: {},
  },
  'website.subscription.manage': {
    subject: 'Your Mera Software updates',
    text: lines(
      'This address is already subscribed to Mera Software updates. You can change your topics or unsubscribe from the link below.', '',
      '**Manage my updates:** {{link}}', '',
      'If you did not ask for this, ignore this email — nothing has changed.',
    ),
    variables: {
      topics: detail('Topics', 'SEO and offers', 'The topics the reader chose'),
      link: detail('Manage link', 'https://www.merasoftware.com/subscribe/manage?token=sample', 'Always added to the mail, even if removed here'),
    },
    blocks: {},
  },
};

definitions['offer.payment.reminder'] = {
  ...definitions['invoice.reminder'],
  build(invoice, reminderMessage) {
    const mail = definitions['invoice.reminder'].build(invoice, reminderMessage);
    return mail ? { ...mail, reminderInvoice: undefined } : null;
  },
};
// The hours this reservation was given: frozen at reserve time from the offer (offerReservations.js holdHours).
const heldHours = reservation => String(require('./offerReservations').holdHours(reservation.offerSnapshot));
// Sent once when a reservation's deadline passes with no project on it (helpers/reservationClosure.js).
definitions['offer.reservation.expired'] = {
  subject: 'Your offer has expired',
  text: lines('Hello {{name}},', '', 'Your {{offerTitle}} reservation has ended and the offer has expired.', '',
    'See our other offers here:', '{{offersLink}}', '',
    'Best wishes for your next project!', '', ...SIGN_OFF),
  replaces: [lines('Hello {{name}},', '', 'Your reservation for {{offerTitle}} has ended, and this offer has now expired.', '',
    'More offers are waiting for you. Visit our offers page:', '{{offersLink}}', '',
    'Better luck next time!', '', ...SIGN_OFF)],
  variables: { name: detail('Name', 'Client'), offerTitle: detail('Offer', 'Website offer'),
    offersLink: detail('Offers page', 'https://www.merasoftware.com/offers', 'The website offers page') },
  blocks: {},
  build(reservation, user) {
    if (!user?.email || !process.env.PORTFOLIO_WEBSITE_URL) return null;
    const href = link(process.env.PORTFOLIO_WEBSITE_URL, '/offers');
    return { to: [user.email], requiredLinks: [href], values: {
      name: text(user.name), offerTitle: text(reservation.offerSnapshot.title), offersLink: href,
    } };
  },
};
// Owner decision 21: the exact new deadline, never a relative "hours left" that ages in transit.
definitions['offer.reservation.extended'] = {
  subject: 'Your offer reservation has been extended',
  text: lines('Hello {{name}},', '', 'Our team has extended your reservation for {{offerTitle}}.',
    '**Reserved price:** {{price}}', '**New payment deadline:** {{deadline}}', '',
    'Complete the required first payment before this deadline to keep the reserved price.', '',
    '**My offers:** {{link}}', '', ...SIGN_OFF),
  variables: { name: detail('Name', 'Client'), offerTitle: detail('Offer', 'Website offer'),
    price: detail('Reserved price', '₹5,000'), deadline: detail('New payment deadline', '30 Oct 2026, 10:00 am IST'),
    link: detail('My offers', 'https://www.merasoftware.com/account/offers') },
  blocks: {},
  build(reservation, user) {
    if (!user?.email || !process.env.PORTFOLIO_WEBSITE_URL || !reservation.extendedUntil) return null;
    const href = link(process.env.PORTFOLIO_WEBSITE_URL, '/account/offers');
    return { to: [user.email], requiredLinks: [href], values: {
      name: text(user.name), offerTitle: text(reservation.offerSnapshot.title), price: money(reservation.reservedPrice),
      deadline: moment(reservation.extendedUntil), link: href,
    } };
  },
};
// --- Reminders and "Start my project" (helpers/reservationReminders.js, helpers/reservationStart.js;
// merasoftware/src/docs/reservation-countdown.md). Owner decision 7 Nov 2026: the time left is shown in
// words next to the exact deadline, which stays the authority if a message arrives late.
// Every link opens the offer page, where the customer presses "Start my project". An archived offer's
// page sends a signed-in customer to My offers instead (website app/offer/[slug]/page.tsx).
const offerPageLink = reservation => link(process.env.PORTFOLIO_WEBSITE_URL, `/offer/${encodeURIComponent(reservation.offerSlug)}`);
const leftWords = ms => require('./reservationStart').timeLeftWords(ms);
// opening: the message's first lines. earlier: the wording shipped before 8 Nov 2026 ([opening, action]), so an
// unedited Standard copy moves to the short text.
const reminderDefinition = (subject, opening, action, sampleLeft, earlier = null) => ({
  subject,
  text: lines('Hello {{name}},', '', ...opening, '', action, '{{link}}', '', ...SIGN_OFF),
  ...(earlier ? { replaces: [lines('Hello {{name}},', '', earlier[0], '**Reserved price:** {{price}}', '', earlier[1], '{{link}}', '', ...SIGN_OFF)] } : {}),
  variables: { name: detail('Name', 'Client'), offerTitle: detail('Offer', 'Website offer'), price: detail('Reserved price', '₹5,000'),
    timeLeft: detail('Time left', sampleLeft, 'The time left when the message is sent, in words'),
    deadline: detail('Reservation ends', '8 Nov 2026, 10:00 am IST', 'The exact deadline in force'),
    link: detail('Offer page', 'https://www.merasoftware.com/offer/website-offer', 'The offer page with the Start my project button') },
  blocks: {},
  build(reservation, user) {
    if (!user?.email || !process.env.PORTFOLIO_WEBSITE_URL) return null;
    const href = offerPageLink(reservation);
    const deadline = new Date(reservation.extendedUntil || reservation.expiresAt);
    return { to: [user.email], requiredLinks: [href], values: {
      name: text(user.name), offerTitle: text(reservation.offerSnapshot.title), price: money(reservation.reservedPrice),
      timeLeft: leftWords(deadline - new Date(reservation.reminderNow || Date.now())), deadline: moment(deadline), link: href,
    } };
  },
});
// Owner decision 8 Nov 2026: four short reminders (helpers/reservationReminders.js); the price is left out.
definitions['offer.reservation.dayPassed'] = reminderDefinition('Your offer reservation: the first 24 hours are over',
  ['The first 24 hours of your {{offerTitle}} reservation are over.', '**Time left:** {{timeLeft}} (ends {{deadline}})'],
  'Start your project to keep the offer price:', 'about 48 hours');
definitions['offer.reservation.reminder'] = reminderDefinition('Your offer reservation ends soon',
  ['Only {{timeLeft}} left on your {{offerTitle}} reservation.', '**Ends:** {{deadline}}'],
  'Press Start my project to keep the offer price:', 'about 24 hours',
  ['Your reservation for {{offerTitle}} ends in {{timeLeft}}, on {{deadline}}.', 'Start your project before then to keep this price. Open your offer and press Start my project:']);
definitions['offer.reservation.sixHours'] = reminderDefinition('Only 6 hours left on your offer reservation',
  ['Only {{timeLeft}} left on your {{offerTitle}} reservation.', '**Ends:** {{deadline}}'],
  'Press Start my project now to keep the offer price:', 'about 6 hours');
definitions['offer.reservation.lastHour'] = reminderDefinition('Last hour: your offer reservation is ending',
  ['Last hour! Your {{offerTitle}} reservation ends on {{deadline}}.'],
  'Press Start my project now, or the offer expires:', 'about 1 hour',
  ['This is the last hour: your reservation for {{offerTitle}} ends in {{timeLeft}}, on {{deadline}}.', 'Press Start my project on your offer now, or this offer expires for you:']);
// To the team, once per request, and again after each full day nobody acted (at most 3 times).
definitions['offer.start.request.admin'] = {
  subject: 'Start project request - {{offerTitle}}',
  text: lines('A customer wants to start their project on a reserved offer. Their reservation is paused until the team acts:',
    'create the project on it, or use Extend deadline on their Reserved offers to resume the countdown.', '',
    '{{waiting}}', '',
    '**Customer:** {{customerName}}', '**Phone:** {{phone}}', '**Email:** {{customerEmail}}', '**Account:** {{account}}', '',
    '**Offer:** {{offerTitle}}', '**Reserved price:** {{price}}', '**Requested on:** {{requestedAt}}', '**Time left when paused:** {{timeLeft}}', '',
    '**Open the lead:** {{leadLink}}', '', ...SYSTEM_SIGN_OFF),
  variables: { customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, phone: detail('Phone', '+919876543210'),
    account: detail('Account', 'Client', 'Client, or Member (needs a client account before the project)'),
    offerTitle: detail('Offer', 'Website offer'), price: detail('Reserved price', '₹5,000'),
    requestedAt: detail('Requested on', '7 Nov 2026, 10:19 am IST'), timeLeft: detail('Time left when paused', 'about 23 hours'),
    leadLink: detail('Lead link', 'https://portal.example.com/admin-panel/leads/123', "The person's lead in the admin Leads list") },
  blocks: { waiting: { label: 'Still waiting', hint: 'Only in the daily reminder: how long the request has waited.',
    sample: () => noteBlock('This request has been waiting 1 day.') } },
  build(reservation, user) {
    const request = reservation.startRequest;
    if (!user || !request) return null;
    const days = reservation.waitingDays;
    return { to: ADMIN_EMAILS, values: {
      customerName: text(user.name), customerEmail: text(user.email), phone: text(user.phone),
      account: reservation.isClient ? 'Client' : 'Member (needs a client account before the project)',
      offerTitle: text(reservation.offerSnapshot.title), price: money(reservation.reservedPrice),
      requestedAt: moment(request.at), timeLeft: leftWords(request.remainingMs),
      leadLink: adminLink(reservation.leadId ? `/admin-panel/leads/${reservation.leadId}` : '/admin-panel/leads'),
    }, blocks: { waiting: days ? noteBlock(`This request has been waiting ${days} day${days === 1 ? '' : 's'}.`) : { html: '', text: '' } } };
  },
};
definitions['offer.start.request.received'] = {
  subject: 'We have received your request to start your project',
  text: lines('Hello {{name}},', '', 'We have received your request to start your project on {{offerTitle}}.', '',
    'Our team will contact you shortly to set up your project. Your reservation is paused, so this offer will not expire while we prepare it.', '',
    '**Reserved price:** {{price}}', '', '**Your offer:** {{link}}', '', ...SIGN_OFF),
  variables: { name: detail('Name', 'Client'), offerTitle: detail('Offer', 'Website offer'), price: detail('Reserved price', '₹5,000'),
    link: detail('Offer page', 'https://www.merasoftware.com/offer/website-offer', 'The offer page') },
  blocks: {},
  build(reservation, user) {
    if (!user?.email || !process.env.PORTFOLIO_WEBSITE_URL) return null;
    const href = offerPageLink(reservation);
    return { to: [user.email], requiredLinks: [href], values: {
      name: text(user.name), offerTitle: text(reservation.offerSnapshot.title), price: money(reservation.reservedPrice), link: href,
    } };
  },
};

// "Start my project" on a package page without an offer (helpers/packageStart.js). No price is held.
const packagePageLink = request => link(process.env.PORTFOLIO_WEBSITE_URL, `/package/${encodeURIComponent(request.packageId)}`);
// What the customer chose on the customize page, in words, from the request's saved choice (packageStart.js).
const PACKAGE_PAYMENT_WORDS = { full: 'Full payment', installments_2: '2 installments (50% + 50%)', installments_3: '3 installments (30% + 30% + 40%)' };
function packageChoiceWords(snapshot) {
  const choice = snapshot?.choice;
  if (!choice) return '';
  if (choice.paymentOption) return `${PACKAGE_PAYMENT_WORDS[choice.paymentOption] || ''}${choice.advanceAmount ? `; ₹${Number(choice.advanceAmount).toLocaleString('en-IN')} advance` : ''}`;
  const length = choice.tenureMonths ? `for ${choice.tenureMonths} month${choice.tenureMonths === 1 ? '' : 's'}` : '';
  const files = choice.files && choice.updates ? `${choice.files} files × ${choice.updates} update${choice.updates === 1 ? '' : 's'} a month` : '';
  return [CYCLE_WORDS[choice.billingCycle], length, files].filter(Boolean).join(', ');
}
// To the team, once per request, and again after each full day nobody acted (at most 3 times).
const PACKAGE_START_INTRO = {
  buy: 'A customer started a package from the website. If they complete the payment, the project is created by itself. '
    + 'Otherwise follow up, create the project on this package in the portal, or close the request in their Reserved offers.',
  callback: 'A customer wants to start their project on a package. Create the project on this package in the portal, '
    + 'or close the request in their Reserved offers.',
};
const PACKAGE_START_ADMIN_BEFORE_CHOICE = lines('A customer wants to start their project on a package. Create the project on this package in the portal,',
  'or close the request in their Reserved offers.', '',
  '{{waiting}}', '',
  '**Customer:** {{customerName}}', '**Phone:** {{phone}}', '**Email:** {{customerEmail}}', '**Account:** {{account}}', '',
  '**Package:** {{packageName}}', '**Package price:** {{price}}', '**Requested on:** {{requestedAt}}', '',
  '**Open the lead:** {{leadLink}}', '', ...SYSTEM_SIGN_OFF);
definitions['package.start.request.admin'] = {
  subject: 'Start project request - {{packageName}}',
  text: lines('{{intro}}', '',
    '{{waiting}}', '',
    '**Customer:** {{customerName}}', '**Phone:** {{phone}}', '**Email:** {{customerEmail}}', '**Account:** {{account}}', '',
    '**Package:** {{packageName}}', '**Package price:** {{price}}', '**Their choice:** {{choice}}', '**To pay first:** {{dueNow}}', '**Requested on:** {{requestedAt}}', '',
    '**Open the lead:** {{leadLink}}', '', ...SYSTEM_SIGN_OFF),
  replaces: [PACKAGE_START_ADMIN_BEFORE_CHOICE],
  variables: { customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, phone: detail('Phone', '+919876543210'),
    account: detail('Account', 'Client', 'Client, or Member (needs a client account before the project)'),
    packageName: detail('Package', 'Business Starter'), price: detail('Package price', '₹9,999'),
    intro: detail('Introduction', PACKAGE_START_INTRO.buy, 'Says whether the customer started buying the package or asked the team to start it for them'),
    choice: detail('Their choice', '2 installments (50% + 50%)', 'How they chose to buy: payment option, or billing cycle, length, files and updates; empty on an older request'),
    dueNow: detail('To pay first', '₹5,000', 'The first payment of their choice; empty on an older request'),
    requestedAt: detail('Requested on', '7 Nov 2026, 10:19 am IST'),
    leadLink: detail('Lead link', 'https://portal.example.com/admin-panel/leads/123', "The person's lead in the admin Leads list") },
  blocks: { waiting: { label: 'Still waiting', hint: 'Only in the daily reminder: how long the request has waited.',
    sample: () => noteBlock('This request has been waiting 1 day.') } },
  build(request, user) {
    if (!user || !request) return null;
    const days = request.waitingDays;
    return { to: ADMIN_EMAILS, values: {
      customerName: text(user.name), customerEmail: text(user.email), phone: text(user.phone),
      account: request.isClient ? 'Client' : 'Member (needs a client account before the project)',
      packageName: text(request.packageSnapshot?.name), price: money(request.packageSnapshot?.price),
      intro: PACKAGE_START_INTRO[request.kind === 'buy' ? 'buy' : 'callback'],
      choice: packageChoiceWords(request.packageSnapshot),
      dueNow: request.packageSnapshot?.quote?.dueNow > 0 ? money(request.packageSnapshot.quote.dueNow) : '',
      requestedAt: moment(request.requestedAt),
      leadLink: adminLink(request.leadId ? `/admin-panel/leads/${request.leadId}` : '/admin-panel/leads'),
    }, blocks: { waiting: days ? noteBlock(`This request has been waiting ${days} day${days === 1 ? '' : 's'}.`) : { html: '', text: '' } } };
  },
};
// To the customer who asked for a callback ("Arrange a callback"), once per request. Never repeated: only the team is reminded.
const PACKAGE_START_RECEIVED_BEFORE_CALLBACK = lines('Hello {{name}},', '', 'We have received your request to start your project on {{packageName}}.', '',
  'Our team will contact you shortly to set up your project.', '',
  '**Package price:** {{price}}', '', '**Your package:** {{link}}', '', ...SIGN_OFF);
definitions['package.start.request.received'] = {
  subject: 'We have received your request to start your project',
  text: lines('Hello {{name}},', '', 'We have received your callback request for {{packageName}}.', '',
    'Our team will call you shortly to help you start your project.', '',
    '**Package price:** {{price}}', '**Your choice:** {{choice}}', '', '**Your package:** {{link}}', '', ...SIGN_OFF),
  replaces: [PACKAGE_START_RECEIVED_BEFORE_CALLBACK],
  variables: { name: detail('Name', 'Client'), packageName: detail('Package', 'Business Starter'), price: detail('Package price', '₹9,999'),
    choice: detail('Your choice', '2 installments (50% + 50%)', 'How they chose to buy: payment option, or billing cycle, length, files and updates; empty on an older request'),
    link: detail('Package page', 'https://www.merasoftware.com/package/business-starter', 'The package page') },
  blocks: {},
  build(request, user) {
    if (!user?.email || !process.env.PORTFOLIO_WEBSITE_URL) return null;
    const href = packagePageLink(request);
    return { to: [user.email], requiredLinks: [href], values: {
      name: text(user.name), packageName: text(request.packageSnapshot?.name), price: money(request.packageSnapshot?.price),
      choice: packageChoiceWords(request.packageSnapshot), link: href,
    } };
  },
};
// To the customer who bought a package project on the website and paid its first payment (helpers/packagePurchase.js),
// once per project. The project exists but is approved only by money: the wallet part at once, a UPI part by the
// team, so this says what happens next instead of "work has begun".
definitions['package.purchase.received'] = {
  subject: 'Your project has been created - {{packageName}}',
  text: lines('Hello {{name}},', '',
    'Your project on {{packageName}} has been created. Once it is approved, your work will start within 4 to 24 hours.', '',
    '## Project Details',
    '**Project:** {{project}}', '**Price:** {{price}}', '**Offer:** {{offer}}', '',
    '## Payment',
    '{{paymentPlan}}', '**Paid from your wallet:** {{walletPaid}}', '**Paid by UPI (our team will verify it):** {{upiAmount}}', '**Invoice:** {{invoiceNumber}}', '',
    "You can follow your project's progress here: {{projectLink}}", '', ...SIGN_OFF),
  variables: { name: NAME, packageName: detail('Package', 'Business Starter'), project: PROJECT,
    price: detail('Price', '₹9,999', 'The project price'), offer: detail('Offer title', 'Diwali Offer', 'Empty when the project has no offer'),
    paymentPlan: detail('Payment plan', 'Payable in 2 installments: ₹5,000 + ₹4,999.', 'One sentence: one-time or installments'),
    walletPaid: detail('Paid from wallet', '₹1,000', 'Empty when nothing came from the wallet'),
    upiAmount: detail('Paid by UPI', '₹4,000', 'Empty when the wallet paid everything'),
    invoiceNumber: INVOICE_NUMBER, projectLink: UPGRADE_LINK, ...GRACE_VARIABLES },
  blocks: {},
  build(purchase, user) {
    if (!purchase?.order || (!user?.email && !user?.phone)) return null;
    const { order } = purchase;
    return { to: user.email ? [user.email] : [], phone: user.phone, values: {
      name: text(user.name), packageName: text(purchase.packageName), project: getOrderDisplayName(order), price: money(order.totalAmount || order.price),
      offer: text(order.projectSnapshot?.offer?.title), paymentPlan: projectPaymentPlan(order),
      walletPaid: purchase.walletPaid > 0 ? money(purchase.walletPaid) : '', upiAmount: purchase.upiPending > 0 ? money(purchase.upiPending) : '',
      invoiceNumber: text(purchase.invoiceNumber), projectLink: projectPage(order), ...graceValues(order),
    } };
  },
};

// --- Plans: every step of a service plan (merasoftware/src/docs/plan.md §4 "Plan communication").
// Sent by helpers/servicePlanNotifications.js as system mail (WhatsApp mirrors every sent mail).
const planLink = order => link(process.env.ADMIN_DASHBOARD_URL, `/plan-details/${order?._id}`);
const planTitle = order => text(order?.servicePlanSnapshot?.serviceName || getOrderDisplayName(order, 'Your plan'));
// What the customer gets, in words, from the order's own frozen snapshot.
const planGets = (order) => {
  const s = order?.servicePlanSnapshot || {};
  if (s.capability !== 'upload_data') return '';
  const files = s.filesLimit ? `${s.filesLimit} files per update` : '';
  const updates = s.limitScope === 'unlimited' ? 'Unlimited updates'
    : s.selectedBillingCycle ? `${s.portalAccessCount} update(s) per billing period` : `${s.portalAccessCount} update(s)`;
  return [updates, files].filter(Boolean).join(', ');
};
const CYCLE_WORDS = { monthly: 'Monthly', quarterly: 'Every 3 months', half_yearly: 'Every 6 months', yearly: 'Yearly' };
const PLAN_LINK = detail('Plan page link', 'https://app.merasoftware.com/plan-details/123', 'The customer’s own plan page');
const UPLOADED_ON = detail('Uploaded on', '28 Oct 2026, 11:30 am IST', 'When the customer sent this upload');
const NOTE = detail('Note from our team', 'Banner changed on the home page.', 'Empty when no note was written');
const uploadValues = (request, order, note) => ({
  name: text(request?.userId?.name), plan: planTitle(order), uploadedOn: moment(request?.createdAt),
  files: request?.files?.length ? `${request.files.length} file(s)` : '', note: text(note), link: planLink(order),
});
const UPLOAD_VARIABLES = { name: NAME, plan: PLAN, uploadedOn: UPLOADED_ON, files: detail('Files', '3 file(s)'), note: NOTE, link: PLAN_LINK };

definitions['plan.started'] = {
  subject: 'Your plan {{plan}} has started',
  text: lines('Hello {{name}},', '',
    'Your plan **{{plan}}** is now active.', '',
    '**What you get:** {{gets}}', '**Billing:** {{billing}}', '**Package price per billing period:** {{packagePrice}}', '**Package duration:** {{packageDuration}}', '**Paid now:** {{paid}}', '**Started on:** {{startedOn}}', '**Plan runs until:** {{endsOn}}', '',
    '{{startInstructions}}',
    '**Your plan:** {{link}}', '', ...SIGN_OFF),
  variables: {
    name: NAME, plan: PLAN, gets: detail('What the customer gets', '3 update(s) per billing period, 20 files per update', 'Empty for a plan without uploads'),
    billing: detail('Billing', 'Every 3 months', '“One-time” for a one-time plan'), paid: detail('Paid now', '₹4,336', 'Empty when nothing was paid yet'),
    packagePrice: detail('Package price per billing period', '₹3,000', 'Frozen cycle price for a package; empty for other plans'),
    packageDuration: detail('Package duration', '6 months', 'Frozen package tenure; empty when not specified'),
    startInstructions: detail('What happens next', 'You can send your data from your plan page whenever you are ready. We will tell you at every step.', 'Based on whether this package accepts uploads'),
    startedOn: detail('Plan start date', '1 Oct 2026', 'The date the plan started; an admin may back-date it'),
    endsOn: detail('Plan end date', '28 Apr 2027', 'Empty when the plan has no end date'), link: PLAN_LINK, ...GRACE_VARIABLES,
  },
  blocks: {},
  build(order, invoice) {
    const user = order?.userId;
    if (!user?.email) return null;
    const s = order.servicePlanSnapshot || {};
    return { to: [user.email], values: {
      name: text(user.name), plan: planTitle(order), gets: planGets(order),
      billing: CYCLE_WORDS[s.selectedBillingCycle] || 'One-time', paid: invoice?.status === 'paid' ? money(invoice.amount) : '',
      packagePrice: order.salesPackage?.package?.id && Number.isFinite(Number(order.serviceCyclePrice)) && order.serviceCyclePrice != null ? money(order.serviceCyclePrice) : '',
      packageDuration: order.salesPackage?.package?.id && Number(order.serviceTenureMonths) > 0 ? `${Number(order.serviceTenureMonths)} ${Number(order.serviceTenureMonths) === 1 ? 'month' : 'months'}` : '',
      startInstructions: order.salesPackage?.package?.id && s.capability !== 'upload_data' ? 'Our team will keep you updated as work progresses.' : 'You can send your data from your plan page whenever you are ready. We will tell you at every step.',
      startedOn: day(order.servicePlanStartDate || order.createdAt), endsOn: day(order.servicePlanEndDate), link: planLink(order), ...graceValues(order, invoice),
    } };
  },
};
// Only an untouched Standard copy moves to the version with the optional
// package details. Custom and edited templates remain exactly as saved.
definitions['plan.started'].replaceUntouched = { subject: definitions['plan.started'].subject, text: definitions['plan.started'].text
  .replace('**Package price per billing period:** {{packagePrice}}\n**Package duration:** {{packageDuration}}\n', '')
  .replace('{{startInstructions}}', 'You can send your data from your plan page whenever you are ready. We will tell you at every step.') };
definitions['plan.payment.received'] = {
  subject: 'Payment received for {{plan}}',
  text: lines('Hello {{name}},', '',
    'We have received your payment for **{{plan}}**.', '',
    '**Amount:** {{amount}}', '**Invoice:** {{invoiceNumber}}', '**Period:** {{period}}', '',
    'Thank you!', '**Your plan:** {{link}}', '', ...SIGN_OFF),
  variables: { name: NAME, plan: PLAN, amount: detail('Amount', '₹4,336'), invoiceNumber: INVOICE_NUMBER,
    period: detail('Period paid for', '28 Jan 2027 – 28 Apr 2027', 'Empty when the period is not known yet'), link: PLAN_LINK, ...GRACE_VARIABLES },
  blocks: {},
  build(order, invoice) {
    const user = order?.userId;
    if (!user?.email) return null;
    const period = order.serviceCurrentCycleStart && order.serviceCurrentCycleEnd ? `${day(order.serviceCurrentCycleStart)} – ${day(order.serviceCurrentCycleEnd)}` : '';
    return { to: [user.email], values: {
      name: text(user.name), plan: planTitle(order), amount: money(invoice?.amount), invoiceNumber: text(invoice?.invoiceNumber), period, link: planLink(order), ...graceValues(order, invoice),
    } };
  },
};
definitions['plan.upload.in_progress'] = {
  subject: 'We are working on your update for {{plan}}',
  text: lines('Hello {{name}},', '',
    'We have taken the data you sent on {{uploadedOn}} ({{files}}) for **{{plan}}** and started working on it.', '',
    '{{note}}', '',
    'We will tell you when it is done.', '**Your plan:** {{link}}', '', ...SIGN_OFF),
  variables: UPLOAD_VARIABLES,
  blocks: {},
  build(request, order, note) {
    return request?.userId?.email ? { to: [request.userId.email], values: uploadValues(request, order, note) } : null;
  },
};
definitions['plan.upload.completed'] = {
  subject: 'Your update for {{plan}} is done',
  text: lines('Hello {{name}},', '',
    'The update you sent on {{uploadedOn}} for **{{plan}}** is complete.', '',
    '**Note from our team:** {{note}}', '',
    'Please check it, and reply if anything needs a change.', '**Your plan:** {{link}}', '', ...SIGN_OFF),
  variables: UPLOAD_VARIABLES,
  blocks: {},
  build(request, order, note) {
    return request?.userId?.email ? { to: [request.userId.email], values: uploadValues(request, order, note) } : null;
  },
};
definitions['plan.upload.rejected'] = {
  subject: 'Please send your data again for {{plan}}',
  text: lines('Hello {{name}},', '',
    'We could not use the data you sent on {{uploadedOn}} for **{{plan}}**.', '',
    '**Reason:** {{note}}', '',
    'This upload has not used any of your plan’s updates. Please send the data again from your plan page.',
    '**Your plan:** {{link}}', '', ...SIGN_OFF),
  variables: UPLOAD_VARIABLES,
  blocks: {},
  build(request, order, note) {
    return request?.userId?.email ? { to: [request.userId.email], values: uploadValues(request, order, note) } : null;
  },
};
// A plan without uploads: our team tells the client what was done (servicePlanNotifications.js).
definitions['plan.work_update'] = {
  subject: 'Work update for {{plan}}',
  text: lines('Hello {{name}},', '',
    'Here is what we did for **{{plan}}** on {{postedOn}}:', '',
    '{{work}}', '',
    'Reply if you have any question.', '**Your plan:** {{link}}', '', ...SIGN_OFF),
  variables: {
    name: NAME, plan: PLAN, postedOn: detail('Posted on', '28 Oct 2026, 11:30 am IST', 'When our team posted the update'),
    work: detail('What was done', 'Live chat is now on every page of your website.'), link: PLAN_LINK,
  },
  blocks: {},
  build(order, entry) {
    const user = order?.userId;
    if (!user?.email) return null;
    return { to: [user.email], values: { name: text(user.name), plan: planTitle(order), postedOn: moment(entry?.at), work: text(entry?.text), link: planLink(order) } };
  },
};

// --- Plan payment (plan.md 4.1): the client sent a UPI payment, an admin rejected it, and the admin's
// copy of every plan purchase. Prepared in the request that caused them (servicePlanNotifications.js);
// customer-started, so each is Off until an admin turns it On in Communication.
const UPI_REFERENCE = detail('UPI reference', '412345678901', 'The 12-digit reference the client entered');
definitions['plan.payment.submitted'] = {
  subject: 'Payment submitted for {{plan}}',
  text: lines('Hello {{name}},', '',
    'We have received your payment details for **{{plan}}**. Our team will check the payment and tell you as soon as it is approved.', '',
    '**Paid from wallet:** {{walletPaid}}', '**Sent by UPI:** {{upiAmount}}', '**UPI reference:** {{upiReference}}', '',
    'You can send your data from your plan page once the payment is approved.',
    '**Your plan:** {{link}}', '', ...SIGN_OFF),
  variables: { name: NAME, plan: PLAN, walletPaid: detail('Paid from wallet', '₹1,000', 'Empty when nothing came from the wallet'),
    upiAmount: detail('Sent by UPI', '₹3,336'), upiReference: UPI_REFERENCE, link: PLAN_LINK, ...GRACE_VARIABLES },
  blocks: {},
  build(order, payment = {}) {
    const user = order?.userId;
    if (!user?.email) return null;
    return { to: [user.email], values: {
      name: text(user.name), plan: planTitle(order), walletPaid: payment.walletPaid > 0 ? money(payment.walletPaid) : '',
      upiAmount: money(payment.upiPending), upiReference: text(payment.upiReference), link: planLink(order), ...graceValues(order),
    } };
  },
};
definitions['plan.payment.rejected'] = {
  subject: 'Payment not approved for {{plan}}',
  text: lines('Hello {{name}},', '',
    'We could not approve your UPI payment for **{{plan}}**, so this plan has not started.', '',
    '**Amount:** {{amount}}', '**UPI reference:** {{upiReference}}', '**Reason:** {{reason}}', '',
    '{{refund}}', '',
    'To get this plan, please buy it again from the plan page. Reply to this message if you think this is a mistake.',
    '**Plan page:** {{link}}', '', ...SIGN_OFF),
  variables: { name: NAME, plan: PLAN, amount: detail('UPI amount', '₹3,336'), upiReference: UPI_REFERENCE,
    reason: detail('Rejection reason', 'Payment not received'),
    refund: detail('Wallet refund', 'The ₹1,000 paid from your wallet has been returned to your wallet.', 'Empty when nothing came from the wallet'),
    link: detail('Plan page link', 'https://app.merasoftware.com/service-plan-detail/123', 'Where the client can buy the plan again'), ...GRACE_VARIABLES },
  blocks: {},
  build(order, transaction, reason) {
    const user = order?.userId;
    if (!user?.email) return null;
    const walletPart = Math.max(0, Number(order.totalAmount || 0) - Number(transaction?.amount || 0));
    return { to: [user.email], values: {
      name: text(user.name), plan: planTitle(order), amount: money(transaction?.amount), upiReference: text(transaction?.upiTransactionId),
      reason: text(reason), refund: walletPart > 0 ? `The ${money(walletPart)} paid from your wallet has been returned to your wallet.` : '',
      link: link(process.env.ADMIN_DASHBOARD_URL, `/service-plan-detail/${order.productId?._id || order.productId}`), ...graceValues(order),
    } };
  },
};
definitions['plan.purchase.admin'] = {
  subject: 'New plan purchase - {{customerName}} - {{plan}}',
  text: lines('{{customerName}} ({{customerEmail}}) bought **{{plan}}**.', '',
    '**Price:** {{price}}', '**Paid from wallet:** {{walletPaid}}', '**UPI to approve:** {{upiAmount}}', '**UPI reference:** {{upiReference}}', '',
    '{{action}}', '',
    '**Client page:** {{clientLink}}', '', ...SYSTEM_SIGN_OFF),
  variables: { customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, plan: PLAN, price: detail('Price', '₹4,336'),
    walletPaid: detail('Paid from wallet', '₹1,000', 'Empty when nothing came from the wallet'),
    upiAmount: detail('UPI to approve', '₹3,336', 'Empty when the wallet paid everything'), upiReference: UPI_REFERENCE,
    action: detail('What to do', 'Action needed: check the UPI payment and approve or reject it.'),
    clientLink: detail('Client page', 'https://app.merasoftware.com/admin-panel/clients/123', 'The client in the admin panel'), ...GRACE_VARIABLES },
  blocks: {},
  build(order, payment = {}) {
    const user = order?.userId;
    if (!user?.email) return null;
    const upi = Number(payment.upiPending || 0) > 0;
    return { to: ADMIN_EMAILS, values: {
      customerName: text(user.name), customerEmail: text(user.email), plan: planTitle(order), price: money(order.totalAmount),
      walletPaid: payment.walletPaid > 0 ? money(payment.walletPaid) : '', upiAmount: upi ? money(payment.upiPending) : '',
      upiReference: text(payment.upiReference),
      action: upi ? 'Action needed: check the UPI payment and approve or reject it.' : 'Paid in full from the wallet. The plan is active.',
      clientLink: adminLink(`/admin-panel/clients/${user._id}`), ...graceValues(order),
    } };
  },
};
// A customer bought a package project on the website and paid its first payment (helpers/packagePurchase.js).
// To the team, once per project; the project already exists in the customer's portal.
definitions['package.purchase.admin'] = {
  subject: 'New package project - {{customerName}} - {{packageName}}',
  text: lines('{{customerName}} ({{customerEmail}}) started a project on **{{packageName}}** from the website.', '',
    '**Project price:** {{price}}', '**Due now:** {{dueNow}}', '**Paid from wallet:** {{walletPaid}}', '**UPI to approve:** {{upiAmount}}', '**UPI reference:** {{upiReference}}', '',
    '{{action}}', '',
    '**Client page:** {{clientLink}}', '', ...SYSTEM_SIGN_OFF),
  variables: { customerName: CUSTOMER_NAME, customerEmail: CUSTOMER_EMAIL, packageName: detail('Package', 'Business Starter'),
    price: detail('Project price', '₹9,999'), dueNow: detail('Due now', '₹9,999', 'The first payment: all of it, the first installment or the first cycle'),
    walletPaid: detail('Paid from wallet', '₹1,000', 'Empty when nothing came from the wallet'),
    upiAmount: detail('UPI to approve', '₹8,999', 'Empty when the wallet paid everything'), upiReference: UPI_REFERENCE,
    action: detail('What to do', 'Action needed: check the UPI payment and approve or reject it.'),
    clientLink: detail('Client page', 'https://app.merasoftware.com/admin-panel/clients/123', 'The client in the admin panel'), ...GRACE_VARIABLES },
  blocks: {},
  build(purchase, user) {
    if (!user?.email || !purchase) return null;
    const upi = Number(purchase.upiPending || 0) > 0;
    return { to: ADMIN_EMAILS, values: {
      customerName: text(user.name), customerEmail: text(user.email), packageName: text(purchase.packageName), price: money(purchase.price),
      dueNow: money(purchase.dueNow), walletPaid: purchase.walletPaid > 0 ? money(purchase.walletPaid) : '', upiAmount: upi ? money(purchase.upiPending) : '',
      upiReference: text(purchase.upiReference),
      action: upi ? 'Action needed: check the UPI payment and approve or reject it. The project starts when you approve.' : 'Paid from the wallet. The project is live in the client\'s portal.',
      clientLink: adminLink(`/admin-panel/clients/${user._id}`), ...graceValues(purchase?.order),
    } };
  },
};

// Invoice wording shipped before 5 Nov 2026 promised an attached PDF; an unedited Standard copy moves to the link.
definitions.sendMonthlyInvoiceEmail.replaces = [definitions.sendMonthlyInvoiceEmail.text
  .replace('- View or download your invoice: {{invoiceLink}}', '- The invoice PDF is attached to this email for your records.')];
module.exports = { definitions, refundTable };

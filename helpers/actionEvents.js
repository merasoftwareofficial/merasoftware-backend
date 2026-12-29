const Event = require('../models/communicationActionEventModel');

const ALWAYS_ONLY = [{ key: 'anytime', label: 'Anytime (always)' }];
const INVOICE_DUE_CONDITIONS = [
  ...ALWAYS_ONLY,
  { key: 'unpaid', label: 'Only if payment is still unpaid' },
  { key: 'installment_due', label: 'Only if current installment is due (unpaid)' },
  { key: 'has_grace_period', label: 'Only if package has a grace period' },
  { key: 'within_grace_period', label: 'Only while grace period is active' },
];
const UPI_PENDING_CONDITIONS = [
  ...ALWAYS_ONLY,
  { key: 'pending_approval', label: 'Only if UPI is submitted (waiting for admin approval)' },
];
const UNPAID_ONLY_CONDITIONS = [
  ...ALWAYS_ONLY,
  { key: 'unpaid', label: 'Only if payment is still unpaid' },
];
const PROJECT_CONDITIONS = [
  ...ALWAYS_ONLY,
  { key: 'unpaid', label: 'Only if payment is still unpaid' },
  { key: 'installment_due', label: 'Only if current installment is due (unpaid)' },
  { key: 'paid', label: 'Only if payment is already paid' },
  { key: 'upload_pending', label: 'Only if data upload is pending' },
];
const DEACTIVATION_CONDITIONS = [
  ...PROJECT_CONDITIONS,
  { key: 'advance_overdue', label: 'Only if deactivated due to unpaid advance balance' },
  { key: 'inactivity', label: 'Only if deactivated due to data/work inactivity' },
];
const PLAN_PURCHASE_CONDITIONS = [
  ...ALWAYS_ONLY,
  { key: 'unpaid', label: 'Only if payment is still unpaid' },
  { key: 'pending_approval', label: 'Only if UPI is submitted (waiting for admin approval)' },
  { key: 'installment_due', label: 'Only if current installment is due (unpaid)' },
  { key: 'paid', label: 'Only if payment is already paid' },
  { key: 'upload_pending', label: 'Only if data upload is pending' },
];
const PLAN_ACTIVE_CONDITIONS = PLAN_PURCHASE_CONDITIONS;

const FLOW_ONLY_ACTIONS = ['stage.continue', 'reminders.stop_all'];
const CRM_FLOW_ACTIONS = ['stage.continue', 'reminders.stop_all', 'lead.create', 'lead.change_stage', 'lead.add_note', 'offer.subscribe'];
const PAYMENT_ACTIONS = [...CRM_FLOW_ACTIONS, 'plan.deactivation_countdown', 'plan.expire', 'plan.stop_renewal'];
const PLAN_ACTIONS = [...CRM_FLOW_ACTIONS, 'plan.deactivation_countdown', 'plan.pause', 'plan.expire', 'plan.stop_renewal'];
const PLAN_EXPIRED_ACTIONS = [...CRM_FLOW_ACTIONS, 'plan.stop_renewal'];

const ACTORS_ADMIN = ['admin'];
const ACTORS_USER = ['user'];
const ACTORS_BOTH = ['admin', 'user'];

const FOLDERS = [
  'Payments & Invoices',
  'Projects, Plans & Packages',
  'Data Uploads & Documents',
  'Leads, Offers & Reservations',
  'Login, Profile, Accounts & Support',
  'Website Content, Products, Broadcast & Settings',
];

// Master SSOT Work Registry (Reminder.md §2-3).
// Every business work ("kaam") declares its folder, plain-English meaning (`when`), entity context (`entityType`),
// allowed dynamic conditions, whether it can stop a reminder (`canStop`), and its natural stop group (`defaultStopOn`).
const ACTIONS = {
  // 1. Payments & Invoices
  'invoice.created': {
    label: 'Payment Due for New Order or Monthly Renewal',
    folder: 'Payments & Invoices',
    when: 'Fires at: (1) Client or Admin creates a new unpaid order/package (without instant payment), or (2) Monthly renewal cron generates the next month\'s due bill. Use it for initial order payment and monthly renewal reminders; stops automatically once paid or UPI is submitted. (For remaining balance after an advance payment, use "Balance Payment Due After Advance".)',
    entityType: 'invoice',
    trigger: true,
    actors: ACTORS_BOTH,
    supportsScope: true,
    supportsPackageRules: true,
    packageTimingKind: 'monthly_billing',
    supportsProjectedBilling: true,
    baseDates: ['due_date', 'grace_end_date', 'trigger_date'],
    conditions: INVOICE_DUE_CONDITIONS,
    systemActions: PAYMENT_ACTIONS,
    defaultStopOn: ['payment.received', 'order.upi_pending'],
  },
  'installment.due': {
    label: 'Balance Payment Due After Advance',
    folder: 'Payments & Invoices',
    when: 'Fires at: (1) Day 1 for Days-gap advance packages, or (2) the moment project progress reaches the set % milestone for Progress-% advance packages. Use this specifically to collect the remaining balance after the first (advance) installment is paid.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_BOTH,
    supportsScope: true,
    supportsPackageRules: true,
    supportsProgress: true,
    baseDates: ['due_date', 'deactivation_date', 'trigger_date'],
    conditions: INVOICE_DUE_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['payment.received', 'order.upi_pending'],
  },
  'payment.received': {
    label: 'Payment Received or Approved (Receipt)',
    folder: 'Payments & Invoices',
    when: 'Fires at: (1) Client pays instantly via Wallet, (2) Admin approves a client\'s submitted UPI payment, or (3) Admin manually marks an order, installment, or monthly renewal as Paid. Use it to send the payment receipt and stop payment-due reminders.',
    entityType: 'invoice',
    trigger: true,
    actors: ACTORS_BOTH,
    canStop: true,
    supportsScope: true,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'order.upi_pending': {
    label: 'Payment Submitted by Client (Approval Pending)',
    folder: 'Payments & Invoices',
    when: 'When a client submits a UPI order or installment payment waiting for admin approval.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: true,
    baseDates: ['due_date', 'trigger_date'],
    conditions: UPI_PENDING_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['payment.received', 'plan.payment_rejected'],
  },
  'checkout.abandoned': {
    label: 'Payment Not Completed (Checkout Abandoned)',
    folder: 'Payments & Invoices',
    when: 'Fires automatically 5 minutes after a user clicks "Proceed to pay" on any Package or Service Plan (website or portal) if they do not submit payment. Does NOT fire if payment is completed within 5 minutes. Sends a "Complete Your Purchase" resume link ({{checkoutLink}}) to the user and/or alerts Admin, and stops automatically once payment is submitted or closed.',
    entityType: 'package_start',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: true,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['payment.received', 'order.upi_pending', 'project.created', 'start_request.closed'],
  },
  'plan.payment_rejected': {
    label: 'Payment Rejected (by Admin)',
    folder: 'Payments & Invoices',
    when: 'Fires at: (1) Admin rejects a client\'s submitted UPI payment for a project, package, or monthly plan, or (2) Admin rejects a wallet recharge request. Use it to notify the client with {{rejectionReason}} and ask them to re-submit payment.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    baseDates: ['due_date', 'trigger_date'],
    conditions: UNPAID_ONLY_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'wallet.recharged': {
    label: 'Wallet recharged',
    folder: 'Payments & Invoices',
    when: 'When an admin recharges a client wallet or demo credit is added.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_BOTH,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'invoice.resent': {
    label: 'Invoice resent',
    folder: 'Payments & Invoices',
    when: 'When an admin resends a project final invoice or monthly payment invoice.',
    entityType: 'invoice',
    trigger: true,
    hidden: true,
    actors: ACTORS_ADMIN,
    supportsScope: true,
    baseDates: ['due_date', 'trigger_date'],
    conditions: UNPAID_ONLY_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'invoice.manual_reminder': {
    label: 'Manual payment reminder',
    folder: 'Payments & Invoices',
    when: 'When an admin manually triggers a payment reminder from payment records.',
    entityType: 'invoice',
    trigger: true,
    hidden: true,
    actors: ACTORS_ADMIN,
    supportsScope: true,
    baseDates: ['due_date', 'trigger_date'],
    conditions: UNPAID_ONLY_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'bank.account_updated': {
    label: 'Bank account added, updated or deleted',
    folder: 'Payments & Invoices',
    when: 'When a user adds, edits, or removes a saved payout bank account.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: FLOW_ONLY_ACTIONS,
  },

  // 2. Projects, Plans & Packages (SSOT unified lifecycle)
  'project.created': {
    label: 'New Order Created (Paid, Advance, or Unpaid)',
    folder: 'Projects, Plans & Packages',
    when: 'Fires at: (1) Client submits or pays a new order on the website/portal, or (2) Admin creates a new project, package, or plan in the Admin Panel — fires ONCE regardless of payment status. Use it only if you need an action on every order creation (use "Payment Due for New Order or Monthly Renewal" for unpaid reminders, and "Project, Plan, or Package Started" for welcome after payment).',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_BOTH,
    canStop: true,
    supportsScope: true,
    packageTimingKind: 'onetime_inactivity',
    supportsProgress: true,
    baseDates: ['due_date', 'deadline_date', 'trigger_date'],
    conditions: PROJECT_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['payment.received'],
  },
  'plan.started': {
    label: 'Project, Plan, or Package Started (First Time Active)',
    folder: 'Projects, Plans & Packages',
    when: 'Fires at: (1) First payment (advance or full) is approved/paid for a new project, package, or monthly plan, or (2) Admin/Client creates an order with Pay-Later terms. Fires ONCE only (skips pending UPI and monthly renewals). Use it to send the Welcome message and ask the client to upload data.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_BOTH,
    canStop: true,
    supportsScope: true,
    supportsPackageRules: true,
    packageTimingKind: 'onetime_inactivity',
    supportsLimit: true,
    supportsProjectedBilling: true,
    baseDates: ['trigger_date', 'deactivation_date', 'due_date', 'grace_end_date', 'expiry_date'],
    conditions: PLAN_ACTIVE_CONDITIONS,
    systemActions: PLAN_ACTIONS,
    defaultStopOn: ['upload.completed', 'payment.received'],
  },
  'project.step_updated': {
    label: 'Project / One-Time Package Progress Updated (Node / %)',
    folder: 'Projects, Plans & Packages',
    when: 'Fires whenever you add or update a client-visible progress Node (%) in the Admin Portal (Add Node / Edit Node) for any custom project or one-time package. Sends the progress update to the client with {{nodeTitle}} and optional {{developerComment}} (if written — completely hidden if left blank), and automatically stops pending upload/download reminders. Tip: Set Max Progress = 99% if you want 100% to send only the Project Completed message.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    supportsProgress: true,
    baseDates: ['deadline_date', 'due_date', 'trigger_date'],
    conditions: PROJECT_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['payment.received', 'project.completed'],
  },
  'project.completed': {
    label: 'Project / One-Time Package Completed (100%)',
    folder: 'Projects, Plans & Packages',
    when: 'Fires once when a custom project or one-time package reaches 100% progress in the Admin Portal. Sends the final completion message to the client (supports optional {{developerComment}} and {{nodeTitle}}), stops in-progress reminders, and can trigger post-completion follow-ups.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    baseDates: ['due_date', 'trigger_date'],
    conditions: PROJECT_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['payment.received'],
  },
  'project.cancelled': {
    label: 'Project / Plan / Package Cancelled',
    folder: 'Projects, Plans & Packages',
    when: 'When an admin cancels a project, package, or plan order.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'project.deactivated': {
    label: 'Project / One-Time Package Deactivated',
    folder: 'Projects, Plans & Packages',
    when: 'One-Time only: fires when a paid or advance one-time project/package is soft-locked after inactivity days OR overdue advance balance days.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: true,
    baseDates: ['trigger_date'],
    conditions: DEACTIVATION_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'project.upgraded': {
    label: 'Project / One-Time Package Complimentary Upgrade',
    folder: 'Projects, Plans & Packages',
    when: 'When an admin gives a free complimentary upgrade on a project.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: true,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'project.upgrade_started': {
    label: 'Complimentary Upgrade Started',
    folder: 'Projects, Plans & Packages',
    when: 'Fires when an admin starts a complimentary upgrade on a completed project.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: true,
    baseDates: ['deadline_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['project.upgrade_completed'],
  },
  'project.upgrade_completed': {
    label: 'Complimentary Upgrade Completed',
    folder: 'Projects, Plans & Packages',
    when: 'Fires when an admin marks a complimentary upgrade as completed.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'preview.updated': {
    label: 'Website preview updated or shared',
    folder: 'Projects, Plans & Packages',
    when: 'When a project website preview is configured, uploaded, shared, or cleaned up.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'plan.purchased': {
    label: 'Service plan purchased',
    folder: 'Projects, Plans & Packages',
    when: 'When a client purchases a service plan from the portal.',
    entityType: 'order',
    trigger: true,
    hidden: true,
    supportsScope: true,
    supportsPackageRules: true,
    supportsLimit: true,
    supportsProjectedBilling: true,
    baseDates: ['trigger_date', 'due_date', 'grace_end_date', 'expiry_date'],
    conditions: PLAN_PURCHASE_CONDITIONS,
    systemActions: PLAN_ACTIONS,
    defaultStopOn: ['payment.received'],
  },
  'package.purchased': {
    label: 'Package purchased',
    folder: 'Projects, Plans & Packages',
    when: 'When a client buys a sales package.',
    entityType: 'order',
    trigger: true,
    aliasOf: 'plan.started',
    supportsScope: true,
    supportsPackageRules: true,
    supportsLimit: true,
    supportsProjectedBilling: true,
    baseDates: ['trigger_date', 'due_date', 'grace_end_date', 'expiry_date'],
    conditions: PLAN_PURCHASE_CONDITIONS,
    systemActions: PLAN_ACTIONS,
    defaultStopOn: ['upload.completed', 'payment.received'],
  },
  'plan.requested': {
    label: 'Plan / Package Requested',
    folder: 'Projects, Plans & Packages',
    when: 'When a visitor or client requests a plan or checks a plan/package quote.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'plan.work_updated': {
    label: 'Monthly Plan Work Update Added',
    folder: 'Projects, Plans & Packages',
    when: 'When an admin posts a work update or changes release mode on an active monthly plan.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: true,
    supportsLimit: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: PLAN_ACTIONS,
  },
  'plan.closed': {
    label: 'Monthly Plan Closed (Renewal Stopped)',
    folder: 'Projects, Plans & Packages',
    when: 'Monthly only: fires when a client or system stops automatic renewal of a monthly service plan.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'package.start_requested': {
    label: 'Package Callback Requested (Team Follow-Up)',
    folder: 'Projects, Plans & Packages',
    when: 'Fires instantly when a visitor or client clicks "Arrange a callback" / "Start my project" on a package page asking the team to contact them.',
    entityType: 'package_start',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: true,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['start_request.closed', 'project.created'],
  },
  'start_request.closed': {
    label: 'Start request closed',
    folder: 'Projects, Plans & Packages',
    when: 'When the team closes or fulfills a package/reservation start request.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'catalogue.plan_updated': {
    label: 'Plan or sales package catalogue updated',
    folder: 'Projects, Plans & Packages',
    when: 'When an admin creates, edits, pauses, links, retires, or deletes a plan or sales package.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: FLOW_ONLY_ACTIONS,
  },

  // 4. Data Uploads & Documents
  'upload.completed': {
    label: 'Client Data / Files Uploaded (Portal or Link)',
    folder: 'Data Uploads & Documents',
    when: 'Fires whenever a client uploads files or submits an update request for any project or monthly plan (from Client Portal or External Upload Link). Sends confirmation/alerts, can trigger follow-up reminders, and automatically stops pending-upload reminders.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: true,
    supportsLimit: true,
    supportsProgress: true,
    baseDates: ['trigger_date', 'deadline_date', 'due_date'],
    conditions: PLAN_ACTIVE_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: [
      'upload.downloaded',
      'plan.upload_in_progress',
      'plan.upload_paused',
      'plan.upload_completed',
      'plan.upload_rejected',
      'plan.upload_updated',
      'project.step_updated',
      'project.completed',
    ],
  },
  'upload.downloaded': {
    label: 'Client Uploaded Data Downloaded (by Admin / Team)',
    folder: 'Data Uploads & Documents',
    when: 'Fires once when an admin/team member first downloads a client\'s uploaded files ZIP (works for One-Time packages, custom projects, and Monthly plans). Does NOT fire on client self-downloads, failed downloads, or repeat downloads. For Monthly plans and packages, this also moves the upload to Under Review.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    supportsLimit: true,
    supportsProgress: true,
    baseDates: ['trigger_date', 'deadline_date', 'due_date'],
    conditions: PLAN_ACTIVE_CONDITIONS,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: [
      'plan.upload_in_progress',
      'plan.upload_paused',
      'plan.upload_completed',
      'plan.upload_rejected',
      'project.step_updated',
      'project.completed',
      'plan.work_updated',
      'plan.upload_updated',
    ],
  },
  'plan.upload_in_progress': {
    label: 'Plan / Monthly Package Work Started (In Progress)',
    folder: 'Data Uploads & Documents',
    when: 'Fires when an admin manually clicks Mark in progress (or resumes from Paused) on a Monthly Plan or Monthly Package upload. Stops Under Review / Download / Paused reminders and notifies the client with optional {{developerComment}}.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    supportsLimit: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: PLAN_ACTIONS,
    defaultStopOn: ['plan.upload_paused', 'plan.upload_completed', 'plan.upload_rejected', 'plan.upload_updated'],
  },
  'plan.upload_paused': {
    label: 'Plan / Monthly Package Work Paused',
    folder: 'Data Uploads & Documents',
    when: 'Fires when an admin pauses work on an in-progress Monthly Plan or Monthly Package upload (e.g. waiting for OTP or client info). Stops In Progress reminders and sends the universal pause message with {{developerComment}}.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    supportsLimit: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: PLAN_ACTIONS,
    defaultStopOn: ['plan.upload_in_progress', 'plan.upload_completed', 'plan.upload_rejected', 'plan.upload_updated'],
  },
  'plan.upload_completed': {
    label: 'Plan / Monthly Package Update Completed (Done)',
    folder: 'Data Uploads & Documents',
    when: 'Fires when an admin manually marks a Monthly Plan or Monthly Package upload as Completed (Done). Stops In Progress / Under Review reminders and notifies the client that their update is complete.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    supportsLimit: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: PLAN_ACTIONS,
  },
  'plan.upload_rejected': {
    label: 'Plan / Monthly Package Upload Rejected',
    folder: 'Data Uploads & Documents',
    when: 'Fires when an admin rejects a Monthly Plan or Monthly Package upload with a reason (returning that update slot to the client). Stops Under Review / In Progress reminders and notifies the client to re-upload.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    supportsLimit: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: PLAN_ACTIONS,
  },
  'plan.upload_updated': {
    label: 'Upload Status Changed (by Admin — All Stages)',
    folder: 'Data Uploads & Documents',
    when: 'Legacy/combined trigger: fires whenever an admin manually changes a Monthly Plan upload\'s status (Under Review, In Progress, Completed, or Rejected). Prefer the stage-specific triggers above for per-stage start/stop control.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: true,
    supportsLimit: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: PLAN_ACTIONS,
  },

  // 5. Leads, Offers & Reservations
  'lead.created': {
    label: 'New Lead Created (by Admin)',
    folder: 'Leads, Offers & Reservations',
    when: 'Fires once when an admin creates a new lead in the Admin Panel (does NOT fire on lead edits or deletes). Sends a welcome/intro message to the lead and/or alerts Admin, and stops follow-up reminders automatically if the lead converts to a client.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['client.account_created'],
  },
  'lead.proposal': {
    label: 'Proposal sent',
    folder: 'Leads, Offers & Reservations',
    when: 'When an admin uploads a proposal or sends a proposal on WhatsApp to a lead.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },
  'lead.message': {
    label: 'Message sent to lead',
    folder: 'Leads, Offers & Reservations',
    when: 'When an admin sends a direct message to a lead.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },
  'lead.final_message_started': {
    label: 'Final message started',
    folder: 'Leads, Offers & Reservations',
    when: 'When a final follow-up message is prepared or decided for a negative/unresponsive lead.',
    entityType: 'final_message',
    trigger: true,
    hidden: true,
    actors: ACTORS_ADMIN,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
    defaultStopOn: ['final_message.stopped', 'whatsapp.ad_received'],
  },
  'final_message.stopped': {
    label: 'Final message stopped',
    folder: 'Leads, Offers & Reservations',
    when: 'When a lead final message follow-up is stopped.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },
  'reservation.created': {
    label: 'Offer reserved',
    folder: 'Leads, Offers & Reservations',
    when: 'When a visitor or customer reserves a limited-time offer.',
    entityType: 'reservation',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['due_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['payment.received', 'reservation.start_requested', 'reservation.expired'],
  },
  'reservation.extended': {
    label: 'Reservation extended',
    folder: 'Leads, Offers & Reservations',
    when: 'When an admin extends the deadline of an offer reservation.',
    entityType: 'reservation',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: false,
    baseDates: ['due_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'reservation.start_requested': {
    label: 'Reservation start requested',
    folder: 'Leads, Offers & Reservations',
    when: 'When a customer clicks Start my project on a reserved offer.',
    entityType: 'reservation',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: false,
    baseDates: ['due_date', 'trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['start_request.closed', 'project.created'],
  },
  'reservation.expired': {
    label: 'Reservation expired',
    folder: 'Leads, Offers & Reservations',
    when: 'When an offer reservation countdown expires without payment.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },
  'offer.target_updated': {
    label: 'Offer target or stage updated',
    folder: 'Leads, Offers & Reservations',
    when: 'When an admin adds people to an offer, updates their offer stage/behaviour, or marks them bought.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },

  // 6. Login, Profile, Accounts & Support
  'user.signed_in': {
    label: 'User login or role switch',
    folder: 'Login, Profile, Accounts & Support',
    when: 'When a user signs in, uses guest login, or switches active role.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    actors: ACTORS_USER,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },
  'user.signed_up': {
    label: 'Website Account Signed Up',
    folder: 'Login, Profile, Accounts & Support',
    when: 'Fires once when a new visitor creates an account on the website\'s Sign Up page (/login). Runs for the newly signed-up user (website member) — does NOT fire on admin-created accounts, logins, or profile updates.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
  },
  'user.profile_updated': {
    label: 'Client Profile Updated',
    folder: 'Login, Profile, Accounts & Support',
    when: 'Fires whenever a logged-in client saves changes to their name, phone number, age, or profile photo in Client Portal > Profile Settings. Runs for that client — does NOT fire on new signups or password changes.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
  },
  'user.profile_completed': {
    label: 'Client Profile / KYC Completed',
    folder: 'Login, Profile, Accounts & Support',
    when: 'Fires once when a logged-in client submits their complete profile and KYC details (DOB, address, documents) in the Client Portal. Runs for that client — does NOT fire on regular profile edits.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
  },
  'client.form_link_submitted': {
    label: 'Client Form Link Completed (Profile / Platforms)',
    folder: 'Login, Profile, Accounts & Support',
    when: 'Fires once when a client fills and submits ALL requested Business Profile and/or Platform Credentials fields on a generated Form Link. Does NOT fire on partial saves or when fields are still pending. Notifies Admin (and/or Client).',
    entityType: 'none',
    trigger: true,
    canStop: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
  },
  'client.account_created': {
    label: 'Client Account Created / Lead Converted',
    folder: 'Login, Profile, Accounts & Support',
    when: 'Fires once when an admin converts a lead into a client OR creates a new customer account directly in the Admin Panel (does NOT fire on team/staff accounts). Sends a portal welcome message and automatically stops pending lead follow-up reminders.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'account.updated': {
    label: 'Account status, password reset or role granted',
    folder: 'Login, Profile, Accounts & Support',
    when: 'Fires when an admin resets a client\'s password, changes account active/blocked status, or grants a role, OR when a logged-in client sets a new password in the Client Portal.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_BOTH,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },
  'ticket.updated': {
    label: 'Support ticket opened or replied',
    folder: 'Login, Profile, Accounts & Support',
    when: 'When a client opens a support ticket or a client/admin replies to a ticket.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_BOTH,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },

  // 7. Website Content, Products, Broadcast & Settings
  'website.content_updated': {
    label: 'Website banner, ad, slide or popup changed',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'When an admin uploads, edits, or deletes a website banner, advertisement, guest slide, or welcome popup.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: FLOW_ONLY_ACTIONS,
  },
  'product.updated': {
    label: 'Store product or category changed',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'When an admin adds, updates, deletes, hides, unhides a product/category or changes base prices.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: FLOW_ONLY_ACTIONS,
  },
  'broadcast.sent': {
    label: 'Offer Campaign Message Sent',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'Runs automatically right after an offer campaign message is delivered to a person on WhatsApp or Email. Useful for sending a follow-up reminder if they haven\'t replied or bought yet.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
    defaultStopOn: ['whatsapp.ad_received'],
  },
  'whatsapp.ad_received': {
    label: 'WhatsApp ad message received',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'When an incoming WhatsApp message matches the Auto Reply ad text.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'subscription.updated': {
    label: 'Subscribed to Offer Updates',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'Runs automatically whenever a visitor, lead, or client subscribes for offer updates — whether from the website popup, 1-click account button, WhatsApp keyword, or 1-tap invite link. Use this to send a welcome message or follow-up reminder.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: CRM_FLOW_ACTIONS,
  },
  'trash.updated': {
    label: 'Record moved to trash, restored or deleted',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'When an admin deletes an order, moves a client to Trash, restores from Trash, or purges permanently.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: FLOW_ONLY_ACTIONS,
  },
  'settings.updated': {
    label: 'Admin, invoice or communication settings changed',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'When an admin updates portal/invoice settings, templates, email policies, auto-reply, WhatsApp, or reminder controls.',
    entityType: 'none',
    trigger: true,
    hidden: true,
    supportsScope: false,
    baseDates: ['trigger_date'],
    conditions: ALWAYS_ONLY,
    systemActions: FLOW_ONLY_ACTIONS,
  },
  'plan.expired': {
    label: 'Monthly Plan / Package Expired',
    folder: 'Projects, Plans & Packages',
    when: 'Fires at: (1) a fixed-tenure monthly plan reaches its end date, or (2) a monthly plan/package renewal grace period ends and the package auto-pauses the plan. Use it to notify the client that their monthly plan has paused or expired.',
    entityType: 'order',
    trigger: true,
    actors: ACTORS_USER,
    canStop: true,
    supportsScope: true,
    supportsPackageRules: true,
    supportsLimit: true,
    baseDates: ['expiry_date', 'trigger_date'],
    conditions: PLAN_ACTIVE_CONDITIONS,
    systemActions: PLAN_EXPIRED_ACTIONS,
    defaultStopOn: ['payment.received'],
  },
  'comment.posted': {
    label: 'Website Comment / Review Posted',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'When a visitor or client posts a new comment or review on the website.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_USER,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
    defaultStopOn: ['comment.approved'],
  },
  'comment.approved': {
    label: 'Comment Approved / Moderated',
    folder: 'Website Content, Products, Broadcast & Settings',
    when: 'When an admin approves or moderates a website comment.',
    entityType: 'none',
    trigger: true,
    actors: ACTORS_ADMIN,
    canStop: true,
    supportsScope: false,
    conditions: ALWAYS_ONLY,
  },
};
const enabled = () => process.env.ACTION_RULES_ENABLED === 'true';

// Records one action. Inside a session the event commits or aborts with the business change.
// `key` makes it idempotent: the same action on the same record is recorded once.
// With ACTION_RULES_ENABLED off nothing is written, so existing flows are unchanged.
async function emitAction(action, { key, entityId, clientId = null, leadId = null, orderId = null, matchKeys = [], details = {}, occurredAt = new Date() }, { session = null } = {}) {
  if (!enabled()) return false;
  if (!ACTIONS[action]) throw new Error(`Unknown action ${action}`);
  let scope = null;
  try { scope = require('./emailController').getActiveRequestScope?.() || null; } catch { scope = null; }
  const nextDetails = { ...details };
  if (scope && !scope.system && scope.req) {
    if (!nextDetails.originSurface) {
      try {
        const matched = require('./communicationActions').matchCatalogAction?.(scope.req.method, scope.req.originalUrl);
        if (matched?.surface) nextDetails.originSurface = matched.surface;
      } catch { /* ignore */ }
    }
    if (!nextDetails.originSurface) {
      const url = String(scope.req.originalUrl || '');
      nextDetails.originSurface = url.includes('/admin/') ? 'Admin' : 'Client';
    }
    if (scope.syncReviewedTemplates?.length && !nextDetails.syncReviewedTemplates) {
      nextDetails.syncReviewedTemplates = [...scope.syncReviewedTemplates];
    }
    if (scope.syncReviewedTrails?.length && !nextDetails.syncReviewedTrails) {
      nextDetails.syncReviewedTrails = [...scope.syncReviewedTrails];
    }
    if (Array.isArray(scope.emittedActions) && !scope.emittedActions.includes(action)) scope.emittedActions.push(action);
    if (Array.isArray(scope.emittedEventKeys) && !scope.emittedEventKeys.includes(key)) scope.emittedEventKeys.push(key);
  }
  if (!nextDetails.originSurface) nextDetails.originSurface = 'System';
  const doc = { action, entityId, clientId, leadId, orderId, matchKeys, details: nextDetails, occurredAt, status: 'new' };
  try {
    await Event.updateOne({ key }, { $setOnInsert: { key, ...doc } }, { upsert: true, ...(session ? { session } : {}) });
    return true;
  } catch (error) {
    // In a transaction the caller must see the failure so the whole change rolls back together.
    if (session) throw error;
    console.error('[action event]', action, error.message);
    return false;
  }
}

const id = value => (value ? String(value) : '');
const invoiceKeys = invoice => [`invoice:${id(invoice._id)}`, ...(invoice.orderId ? [`order:${id(invoice.orderId)}`] : [])];

const invoiceCreated = (invoice, session, { isBackdated = false } = {}) => emitAction('invoice.created', {
  key: `invoice.created:${id(invoice._id)}`, entityId: invoice._id, clientId: invoice.userId, orderId: invoice.orderId,
  matchKeys: invoiceKeys(invoice), occurredAt: invoice.createdAt || new Date(),
  details: {
    invoiceType: invoice.invoiceType,
    amount: invoice.amount,
    dueDate: invoice.dueDate,
    invoiceNumber: invoice.invoiceNumber,
    ...(invoice.serviceCycleNumber ? { serviceCycleNumber: invoice.serviceCycleNumber } : {}),
    ...(isBackdated ? { isBackdated: true } : {}),
    ...(invoice.invoiceType === 'plan_renewal' ? { originSurface: 'System' } : {}),
  },
}, { session });

// Only a fully paid invoice counts. The order key is added later by the worker, once it knows
// that no other invoice of the order is still open (helpers/actionRuleWorker.js).
const paymentReceived = (invoice, session, { isBackdated, occurredAt } = {}) => {
  if (invoice.status !== 'paid') return Promise.resolve(false);
  const paidAt = occurredAt || invoice.paidDate || new Date();
  const backdated = isBackdated !== undefined
    ? Boolean(isBackdated)
    : require('./paymentDueDate').isBackdatedDate(paidAt);
  return emitAction('payment.received', {
    key: `payment.received:${id(invoice._id)}`, entityId: invoice._id, clientId: invoice.userId, orderId: invoice.orderId,
    matchKeys: [`invoice:${id(invoice._id)}`], occurredAt: paidAt,
    details: { amount: invoice.amount, invoiceNumber: invoice.invoiceNumber, ...(backdated ? { isBackdated: true } : {}) },
  }, { session });
};

function projectCompleted(order, { isBackdated, occurredAt, messageText = '', nodeTitle = '' } = {}) {
  if (!(Number(order.projectProgress) >= 100)) return Promise.resolve(false);
  const round = (order.lifecycleEvents || []).filter(row => row.eventType === 'completed').length || 1;
  const completedAt = occurredAt || order.completedAt || new Date();
  const backdated = isBackdated !== undefined
    ? Boolean(isBackdated)
    : require('./paymentDueDate').isBackdatedDate(completedAt);
  const cleanNodeTitle = String(nodeTitle || '').trim();
  const cleanComment = String(messageText || '').trim();
  return emitAction('project.completed', { key: `project.completed:${id(order._id)}:${round}`, entityId: order._id,
    clientId: order.userId, orderId: order._id, matchKeys: [`order:${id(order._id)}`], occurredAt: completedAt,
    details: {
      ...(backdated ? { isBackdated: true } : {}),
      ...(cleanNodeTitle ? { nodeTitle: cleanNodeTitle } : {}),
      ...(cleanComment ? { developerComment: cleanComment } : {}),
    } });
}

const planStarted = (order, { isBackdated = false, session = null, occurredAt = null } = {}) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('plan.started', {
    key: `plan.started:${id(order._id)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: { ...(isBackdated ? { isBackdated: true } : {}) },
    occurredAt: occurredAt || (isBackdated ? (order.serviceCurrentCycleStartDate || order.createdAt || new Date()) : new Date()),
  }, { session });
};

const whatsappAdReceived = (row, { leadId = null, clientId = null } = {}) => {
  if (!leadId && !clientId) return Promise.resolve(false);
  const matchKeys = [
    ...(leadId ? [`lead:${id(leadId)}`] : []),
    ...(clientId ? [`client:${id(clientId)}`] : []),
  ];
  return emitAction('whatsapp.ad_received', {
    key: `whatsapp.ad_received:${id(row._id)}`,
    entityId: row._id,
    clientId,
    leadId,
    matchKeys,
    occurredAt: row.sentAt || row.createdAt || new Date(),
    details: { phone: row.phone, text: row.text, profileName: row.profileName || '' },
  });
};

const broadcastSent = (broadcastId, leadId, { anchorAt = new Date() } = {}) => {
  if (!broadcastId || !leadId) return Promise.resolve(false);
  return emitAction('broadcast.sent', {
    key: `broadcast.sent:${id(broadcastId)}:${id(leadId)}`,
    entityId: broadcastId,
    leadId,
    matchKeys: [`lead:${id(leadId)}`],
    occurredAt: anchorAt,
  });
};

const reservationStartRequested = (row, requestIndex = 0) => {
  if (!row?._id || !row?.userId) return Promise.resolve(false);
  const reqAt = row.startRequests?.[requestIndex]?.at || row.startRequestedAt || new Date();
  return emitAction('reservation.start_requested', {
    key: `reservation.start_requested:${id(row._id)}:${requestIndex}`,
    entityId: row._id,
    clientId: row.userId,
    leadId: row.leadId || null,
    matchKeys: [`reservation:${id(row._id)}`],
    occurredAt: reqAt,
    details: { requestIndex },
  });
};

const packageStartRequested = row => {
  if (!row?._id || !row?.userId) return Promise.resolve(false);
  return emitAction('package.start_requested', {
    key: `package.start_requested:${id(row._id)}`,
    entityId: row._id,
    clientId: row.userId,
    leadId: row.leadId || null,
    matchKeys: [`package_start:${id(row._id)}`],
    occurredAt: row.requestedAt || new Date(),
    details: {
      packageId: row.packageId || '',
      itemType: row.itemType || 'package',
      billing: row.packageSnapshot?.billing || 'one_time',
      itemName: row.packageSnapshot?.name || '',
      amount: row.packageSnapshot?.quote?.dueNow ?? row.packageSnapshot?.price ?? null,
    },
  });
};

const checkoutAbandoned = row => {
  if (!row?._id || !row?.userId) return Promise.resolve(false);
  return emitAction('checkout.abandoned', {
    key: `checkout.abandoned:${id(row._id)}`,
    entityId: row._id,
    clientId: row.userId,
    leadId: row.leadId || null,
    matchKeys: [`package_start:${id(row._id)}`, `checkout:${id(row._id)}`],
    occurredAt: row.abandonedAt || new Date(),
    details: {
      packageId: row.packageId || '',
      itemType: row.itemType || 'package',
      billing: row.packageSnapshot?.billing || 'one_time',
      itemName: row.packageSnapshot?.name || '',
      amount: row.packageSnapshot?.quote?.dueNow ?? row.packageSnapshot?.price ?? null,
      resumePath: row.resumePath || '',
    },
  });
};

const projectCreated = (order, { reservationId = null, packageStartId = null, isBackdated = false, session = null } = {}) => {
  if (!order?._id) return Promise.resolve(false);
  const matchKeys = [
    `order:${id(order._id)}`,
    ...(reservationId ? [`reservation:${id(reservationId)}`] : []),
    ...(packageStartId ? [`package_start:${id(packageStartId)}`] : []),
  ];
  const res = emitAction('project.created', {
    key: `project.created:${id(order._id)}`,
    entityId: order._id,
    clientId: order.userId || null,
    orderId: order._id,
    matchKeys,
    details: { ...(isBackdated ? { isBackdated: true } : {}) },
    occurredAt: order.createdAt || new Date(),
  }, { session });
  const dueInst = require('./projectDuePayment').dueInstallment(order);
  if (dueInst?.dueDate && !dueInst.paid && Number(dueInst.installmentNumber || 1) >= 2) {
    installmentDue(order, dueInst, { session }).catch((err) => console.error('[action installment.due]', err.message));
  }
  return res;
};

const startRequestClosed = ({ reservationId = null, packageStartId = null, clientId = null } = {}) => {
  if (!reservationId && !packageStartId) return Promise.resolve(false);
  const matchKeys = [
    ...(reservationId ? [`reservation:${id(reservationId)}`] : []),
    ...(packageStartId ? [`package_start:${id(packageStartId)}`] : []),
  ];
  const targetId = reservationId || packageStartId;
  return emitAction('start_request.closed', {
    key: `start_request.closed:${id(targetId)}:${Date.now()}`,
    entityId: targetId,
    clientId,
    matchKeys,
  });
};

const reservationCreated = (row, session = null) => {
  if (!row?._id || !row?.userId) return Promise.resolve(false);
  const deadline = row.extendedUntil || row.expiresAt;
  return emitAction('reservation.created', {
    key: `reservation.created:${id(row._id)}`,
    entityId: row._id,
    clientId: row.userId,
    leadId: row.leadId || null,
    matchKeys: [`reservation:${id(row._id)}`],
    occurredAt: row.reservedAt || new Date(),
    details: { dueDate: deadline },
  }, { session });
};

const reservationExpired = (row, now = new Date()) => {
  if (!row?._id) return Promise.resolve(false);
  return emitAction('reservation.expired', {
    key: `reservation.expired:${id(row._id)}`,
    entityId: row._id,
    clientId: row.userId || null,
    matchKeys: [`reservation:${id(row._id)}`],
    occurredAt: now,
  });
};

const finalMessageStarted = (row, { leadId = null, clientId = null } = {}) => {
  if (!row?._id || (!leadId && !clientId)) return Promise.resolve(false);
  return emitAction('lead.final_message_started', {
    key: `lead.final_message_started:${id(row._id)}`,
    entityId: row._id,
    leadId,
    clientId,
    matchKeys: [`final_message:${id(row._id)}`, ...(leadId ? [`lead:${id(leadId)}`] : [])],
    occurredAt: row.sentAt || new Date(),
  });
};

const finalMessageStopped = row => {
  if (!row?._id) return Promise.resolve(false);
  return emitAction('final_message.stopped', {
    key: `final_message.stopped:${id(row._id)}`,
    entityId: row._id,
    leadId: row.leadId || null,
    matchKeys: [`final_message:${id(row._id)}`],
  });
};

const leadCreated = lead => {
  if (!lead?._id) return Promise.resolve(false);
  return emitAction('lead.created', {
    key: `lead.created:${id(lead._id)}`,
    entityId: lead._id,
    leadId: lead._id,
    matchKeys: [`lead:${id(lead._id)}`],
    occurredAt: lead.createdAt || new Date(),
  });
};

const clientAccountCreated = (user, { leadId = null } = {}) => {
  if (!user?._id) return Promise.resolve(false);
  return emitAction('client.account_created', {
    key: `client.account_created:${id(user._id)}`,
    entityId: user._id,
    clientId: user._id,
    matchKeys: [`client:${id(user._id)}`, ...(leadId ? [`lead:${id(leadId)}`] : [])],
  });
};

const leadProposalSent = (lead, version = 1) => {
  if (!lead?._id) return Promise.resolve(false);
  return emitAction('lead.proposal', {
    key: `lead.proposal:${id(lead._id)}:${version}:${Date.now()}`,
    entityId: lead._id,
    leadId: lead._id,
    matchKeys: [`lead:${id(lead._id)}`],
    details: { version },
  });
};

const leadMessageSent = lead => {
  if (!lead?._id) return Promise.resolve(false);
  return emitAction('lead.message', {
    key: `lead.message:${id(lead._id)}:${Date.now()}`,
    entityId: lead._id,
    leadId: lead._id,
    matchKeys: [`lead:${id(lead._id)}`],
  });
};

const emitUploadEvent = (actionKey, record, extraDetails = {}) => {
  if (!record?._id) return Promise.resolve(false);
  const clientId = record.userId?._id || record.userId || null;
  const orderId = record.updatePlanId?._id || record.updatePlanId || null;
  const matchKeys = [
    `upload:${id(record._id)}`,
    ...(orderId ? [`order:${id(orderId)}`] : []),
    ...(clientId ? [`client:${id(clientId)}`] : []),
  ];
  return emitAction(actionKey, {
    key: `${actionKey}:${id(record._id)}`,
    entityId: orderId || record._id,
    clientId,
    orderId,
    matchKeys,
    details: { requestId: id(record._id), title: record.title || record.subject || '', ...extraDetails },
  });
};

const uploadCompleted = record => emitUploadEvent('upload.completed', record);

const uploadDownloaded = (record, { downloadedBy = null } = {}) =>
  emitUploadEvent('upload.downloaded', record, {
    originSurface: 'Admin',
    ...(downloadedBy ? { downloadedBy: id(downloadedBy) } : {}),
  });

const hasActiveTrail = async (action) => {
  if (!action) return false;
  return Boolean(await require('../models/communicationActionRuleModel').exists({
    trailId: { $ne: null },
    startMode: { $in: [null, 'event'] },
    $or: [{ action }, { actions: action }],
    enabled: true,
    control: { $in: ['auto', 'review'] },
  }));
};

const orderUpiPending = (order, { txId = null, amount = null } = {}) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('order.upi_pending', {
    key: txId ? `order.upi_pending:${id(order._id)}:${id(txId)}` : `order.upi_pending:${id(order._id)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    ...(Number.isFinite(Number(amount)) && Number(amount) > 0 ? { details: { amount: Number(amount) } } : {}),
  });
};

const invoiceResent = invoice => {
  if (!invoice?._id) return Promise.resolve(false);
  return emitAction('invoice.resent', {
    key: `invoice.resent:${id(invoice._id)}:${Date.now()}`,
    entityId: invoice._id,
    clientId: invoice.userId || null,
    orderId: invoice.orderId || null,
    matchKeys: invoiceKeys(invoice),
  });
};

const invoiceManualReminder = invoice => {
  if (!invoice?._id) return Promise.resolve(false);
  return emitAction('invoice.manual_reminder', {
    key: `invoice.manual_reminder:${id(invoice._id)}:${Date.now()}`,
    entityId: invoice._id,
    clientId: invoice.userId || null,
    orderId: invoice.orderId || null,
    matchKeys: invoiceKeys(invoice),
  });
};

const planRequested = (lead, planName = '') => {
  if (!lead?._id) return Promise.resolve(false);
  return emitAction('plan.requested', {
    key: `plan.requested:${id(lead._id)}:${Date.now()}`,
    entityId: lead._id,
    leadId: lead._id,
    matchKeys: [`lead:${id(lead._id)}`],
    details: { planName },
  });
};

const planWorkUpdated = (order, entryId) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('plan.work_updated', {
    key: `plan.work_updated:${id(order._id)}:${id(entryId)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
  });
};

const UPLOAD_STAGE_EVENT = Object.freeze({
  in_progress: 'plan.upload_in_progress',
  paused: 'plan.upload_paused',
  completed: 'plan.upload_completed',
  rejected: 'plan.upload_rejected',
});

const planUploadStage = (order, requestId, status, { originSurface = 'Admin', note = '', step = null } = {}) => {
  const action = UPLOAD_STAGE_EVENT[status];
  if (!order?._id || !action) return Promise.resolve(false);
  const stepSuffix = step != null ? `:${step}` : '';
  return emitAction(action, {
    key: `${action}:${id(requestId)}${stepSuffix}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: { status, originSurface, ...(note ? { developerComment: note } : {}) },
  });
};

const planUploadUpdated = (order, requestId, status) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('plan.upload_updated', {
    key: `plan.upload_updated:${id(requestId)}:${status}:${Date.now()}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: { status },
  });
};

const planPaymentRejected = (order, reason = '', extra = {}) => {
  const tx = extra?.transaction || null;
  const entityId = order?._id || tx?._id;
  if (!entityId) return Promise.resolve(false);
  const clientId = order?.userId?._id || order?.userId || tx?.userId?._id || tx?.userId || null;
  const rawAmount = extra?.amount ?? tx?.amount ?? null;
  const amount = rawAmount !== null && rawAmount !== undefined && Number.isFinite(Number(rawAmount)) ? Number(rawAmount) : null;
  const cleanReason = String(reason || '').trim();
  const isWalletRecharge = !order?._id && Boolean(tx?._id);
  return emitAction('plan.payment_rejected', {
    key: `plan.payment_rejected:${id(entityId)}:${Date.now()}`,
    entityId,
    clientId,
    orderId: order?._id || null,
    matchKeys: [order?._id ? `order:${id(order._id)}` : `transaction:${id(entityId)}`],
    details: {
      originSurface: 'Admin',
      reason: cleanReason,
      ...(amount !== null ? { amount } : {}),
      ...(isWalletRecharge ? { isWalletRecharge: true } : {}),
    },
  });
};

const planPurchased = order => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('plan.purchased', {
    key: `plan.purchased:${id(order._id)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    occurredAt: order.serviceCurrentCycleStartDate || order.createdAt || new Date(),
  });
};

const projectCancelled = order => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('project.cancelled', {
    key: `project.cancelled:${id(order._id)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
  });
};

const projectDeactivated = (order, { deactivationReason = '' } = {}) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('project.deactivated', {
    key: `project.deactivated:${id(order._id)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    ...(deactivationReason ? { details: { deactivationReason } } : {}),
    occurredAt: order.projectDeactivatedAt || new Date(),
  });
};

const upgradeEventDetails = (stage, upgrade) => ({
  stage,
  ...(upgrade?._id ? { upgradeId: String(upgrade._id) } : {}),
  ...(upgrade?.upgradeNumber ? { upgradeNumber: upgrade.upgradeNumber } : {}),
  ...(upgrade?.workType ? { workType: upgrade.workType } : {}),
  ...(Array.isArray(upgrade?.services) ? { services: upgrade.services } : {}),
  ...(upgrade?.expectedCompletionDate ? { expectedCompletionDate: upgrade.expectedCompletionDate, dueDate: upgrade.expectedCompletionDate } : {}),
});

const projectUpgraded = (order, stage = 'offer', upgrade = null) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('project.upgraded', {
    key: `project.upgraded:${id(order._id)}:${stage}:${upgrade?._id ? id(upgrade._id) : Date.now()}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: upgradeEventDetails(stage, upgrade),
  });
};

const projectUpgradeStarted = (order, upgrade) => {
  if (!order?._id || !upgrade?._id) return Promise.resolve(false);
  return emitAction('project.upgrade_started', {
    key: `project.upgrade_started:${id(order._id)}:${id(upgrade._id)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: upgradeEventDetails('started', upgrade),
    occurredAt: upgrade.startedAt || new Date(),
  });
};

const projectUpgradeCompleted = (order, upgrade) => {
  if (!order?._id || !upgrade?._id) return Promise.resolve(false);
  return emitAction('project.upgrade_completed', {
    key: `project.upgrade_completed:${id(order._id)}:${id(upgrade._id)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: upgradeEventDetails('completed', upgrade),
    occurredAt: upgrade.completedAt || new Date(),
  });
};

const installmentDue = (order, installment, { session = null } = {}) => {
  if (!order?._id || !installment?.dueDate || installment.paid) return Promise.resolve(false);
  const num = Number(installment.installmentNumber || 2);
  return emitAction('installment.due', {
    key: `installment.due:${id(order._id)}:${num}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: {
      installmentNumber: num,
      dueDate: installment.dueDate,
      progress: Number(order.projectProgress || 0),
    },
    occurredAt: new Date(),
  }, { session });
};

const projectStepUpdated = (order, nodeOrId, { messageText = '' } = {}) => {
  if (!order?._id) return Promise.resolve(false);
  const nodeObj = typeof nodeOrId === 'object' && nodeOrId !== null ? nodeOrId : null;
  const nodeId = nodeObj
    ? (nodeObj.nodeId || nodeObj._id || order.projectProgress || 'step')
    : (nodeOrId || order.projectProgress || 'step');
  const resolvedNode = nodeObj || (Array.isArray(order.projectNodes) ? order.projectNodes.find(n => String(n?.nodeId || n?._id) === String(nodeId)) : null);
  if (resolvedNode?.visibleToClient === false) return Promise.resolve(false);
  const nodeTitle = String(resolvedNode?.title || '').trim();
  const developerComment = String(messageText || '').trim();
  const dueInst = require('./projectDuePayment').dueInstallment(order);
  if (dueInst?.dueDate && !dueInst.paid && Number(dueInst.installmentNumber || 1) >= 2) {
    installmentDue(order, dueInst).catch((err) => console.error('[action installment.due]', err.message));
  }
  return emitAction('project.step_updated', {
    key: `project.step_updated:${id(order._id)}:${id(nodeId)}:${Number(order.projectProgress || 0)}`,
    entityId: order._id,
    clientId: order.userId?._id || order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: {
      progress: Number(order.projectProgress || 0),
      originSurface: 'Admin',
      ...(nodeId ? { nodeId: String(nodeId) } : {}),
      ...(nodeTitle ? { nodeTitle } : {}),
      ...(developerComment ? { developerComment } : {}),
    },
  });
};

const packagePurchased = (order, { isBackdated = false, session = null } = {}) =>
  planStarted(order, { isBackdated, session });

const reservationExtended = row => {
  if (!row?._id || !row?.userId) return Promise.resolve(false);
  return emitAction('reservation.extended', {
    key: `reservation.extended:${id(row._id)}:${(row.extensions || []).length}`,
    entityId: row._id,
    clientId: row.userId,
    matchKeys: [`reservation:${id(row._id)}`],
    details: { dueDate: row.extendedUntil || row.expiresAt },
  });
};

const planExpired = order => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('plan.expired', {
    key: `plan.expired:${id(order._id)}:${order.serviceCurrentCycleNumber || 1}`,
    entityId: order._id,
    clientId: order.userId || null,
    orderId: order._id,
    matchKeys: [`order:${id(order._id)}`],
    details: { remainingLimit: order.currentMonthUpdatesRemaining ?? null },
  });
};

const commentPosted = ({ commentId, blogId = '', userId = null, userName = '', status = 'pending' } = {}) => {
  if (!commentId) return Promise.resolve(false);
  const mongoose = require('mongoose');
  const entityId = mongoose.Types.ObjectId.isValid(String(commentId))
    ? new mongoose.Types.ObjectId(String(commentId))
    : new mongoose.Types.ObjectId();
  const clientId = userId && mongoose.Types.ObjectId.isValid(String(userId)) ? userId : null;
  return emitAction('comment.posted', {
    key: `comment.posted:${String(commentId)}`,
    entityId,
    clientId,
    matchKeys: [`comment:${String(commentId)}`],
    details: { commentId: String(commentId), blogId: String(blogId || ''), userName: String(userName || ''), status: String(status || ''), originSurface: 'Website' },
  });
};

const commentApproved = ({ commentId, blogId = '', status = 'visible' } = {}) => {
  if (!commentId) return Promise.resolve(false);
  const mongoose = require('mongoose');
  const entityId = mongoose.Types.ObjectId.isValid(String(commentId))
    ? new mongoose.Types.ObjectId(String(commentId))
    : new mongoose.Types.ObjectId();
  return emitAction('comment.approved', {
    key: `comment.approved:${String(commentId)}`,
    entityId,
    matchKeys: [`comment:${String(commentId)}`],
    details: { commentId: String(commentId), blogId: String(blogId || ''), status: String(status || ''), originSurface: 'Admin' },
  });
};

const TRIGGER_ALIASES = Object.entries(ACTIONS).reduce((acc, [key, meta]) => {
  if (meta?.aliasOf) {
    acc[meta.aliasOf] = acc[meta.aliasOf] || [meta.aliasOf];
    acc[meta.aliasOf].push(key);
  }
  return acc;
}, {});

const normalizeTriggerKey = key => {
  const k = String(key || '').trim();
  return ACTIONS[k]?.aliasOf || k;
};

const expandTriggerAliases = list => {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const k = String(raw || '').trim();
    if (!k) continue;
    const expanded = TRIGGER_ALIASES[k] || [k];
    for (const item of expanded) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
};

const walletRecharged = (transaction, { originSurface = null } = {}) => {
  if (!transaction?._id) return Promise.resolve(false);
  return emitAction('wallet.recharged', {
    key: `wallet.recharged:${id(transaction._id)}`,
    entityId: transaction._id,
    clientId: transaction.userId?._id || transaction.userId || null,
    details: {
      amount: Number(transaction.amount || 0),
      paymentMethod: transaction.paymentMethod || '',
      ...(originSurface ? { originSurface } : {}),
    },
  });
};

const planClosed = (order, { reason = '', originSurface = '' } = {}) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('plan.closed', {
    key: `plan.closed:${id(order._id)}:${Date.now()}`,
    entityId: order._id,
    orderId: order._id,
    clientId: order.userId?._id || order.userId || null,
    matchKeys: [`order:${id(order._id)}`],
    details: { reason, ...(originSurface ? { originSurface } : {}) },
  });
};

const userSignedIn = (user, { originSurface = 'Client', role = '' } = {}) => {
  if (!user?._id) return Promise.resolve(false);
  return emitAction('user.signed_in', {
    key: `user.signed_in:${id(user._id)}:${Date.now()}`,
    entityId: user._id,
    clientId: user._id,
    matchKeys: [`user:${id(user._id)}`],
    details: { role: role || user.role || '', ...(originSurface ? { originSurface } : {}) },
  });
};

const userSignedUp = (user, { stage = 'signup', originSurface = 'Website' } = {}) => {
  if (!user?._id) return Promise.resolve(false);
  return emitAction('user.signed_up', {
    key: `user.signed_up:${id(user._id)}`,
    entityId: user._id,
    clientId: user._id,
    matchKeys: [`user:${id(user._id)}`],
    details: { stage, ...(originSurface ? { originSurface } : {}) },
  });
};

const userProfileUpdated = (user, { originSurface = 'Client' } = {}) => {
  if (!user?._id) return Promise.resolve(false);
  return emitAction('user.profile_updated', {
    key: `user.profile_updated:${id(user._id)}:${Date.now()}`,
    entityId: user._id,
    clientId: user._id,
    matchKeys: [`user:${id(user._id)}`],
    details: { ...(originSurface ? { originSurface } : {}) },
  });
};

const userProfileCompleted = (user, { originSurface = 'Client' } = {}) => {
  if (!user?._id) return Promise.resolve(false);
  return emitAction('user.profile_completed', {
    key: `user.profile_completed:${id(user._id)}`,
    entityId: user._id,
    clientId: user._id,
    matchKeys: [`user:${id(user._id)}`],
    details: { ...(originSurface ? { originSurface } : {}) },
  });
};

const clientFormLinkSubmitted = (user, link, { originSurface = 'Client', platforms = [] } = {}) => {
  if (!user?._id || !link?._id) return Promise.resolve(false);
  return emitAction('client.form_link_submitted', {
    key: `client.form_link_submitted:${id(link._id)}`,
    entityId: link._id,
    clientId: user._id,
    matchKeys: [`user:${id(user._id)}`],
    details: {
      ...(originSurface ? { originSurface } : {}),
      linkId: id(link._id),
      ...(Array.isArray(platforms) && platforms.length ? { platforms } : {}),
    },
  });
};

const accountUpdated = (user, { changeType = 'updated', originSurface = 'Admin' } = {}) => {
  if (!user?._id) return Promise.resolve(false);
  return emitAction('account.updated', {
    key: `account.updated:${id(user._id)}:${changeType}:${Date.now()}`,
    entityId: user._id,
    clientId: user._id,
    matchKeys: [`user:${id(user._id)}`],
    details: { changeType, ...(originSurface ? { originSurface } : {}) },
  });
};

const ticketUpdated = (ticket, { eventType = 'replied', originSurface = 'Client' } = {}) => {
  if (!ticket?._id) return Promise.resolve(false);
  return emitAction('ticket.updated', {
    key: `ticket.updated:${id(ticket._id)}:${eventType}:${Date.now()}`,
    entityId: ticket._id,
    clientId: ticket.userId?._id || ticket.userId || null,
    matchKeys: [`ticket:${id(ticket._id)}`],
    details: { ticketNumber: ticket.ticketNumber || '', status: ticket.status || '', eventType, ...(originSurface ? { originSurface } : {}) },
  });
};

const previewUpdated = (order, { previewUrl = '', originSurface = 'Admin' } = {}) => {
  if (!order?._id) return Promise.resolve(false);
  return emitAction('preview.updated', {
    key: `preview.updated:${id(order._id)}:${Date.now()}`,
    entityId: order._id,
    orderId: order._id,
    clientId: order.userId?._id || order.userId || null,
    matchKeys: [`order:${id(order._id)}`],
    details: { previewUrl, ...(originSurface ? { originSurface } : {}) },
  });
};

const subscriptionUpdated = (lead, { created = true, originSurface = 'Website' } = {}) => {
  if (!lead?._id) return Promise.resolve(false);
  return emitAction('subscription.updated', {
    key: `subscription.updated:${id(lead._id)}:${Date.now()}`,
    entityId: lead._id,
    leadId: lead._id,
    matchKeys: [`lead:${id(lead._id)}`],
    details: { created: Boolean(created), ...(originSurface ? { originSurface } : {}) },
  });
};

const bankAccountUpdated = (user, { action = 'updated', accountId = '', originSurface = 'Client' } = {}) => {
  if (!user?._id) return Promise.resolve(false);
  return emitAction('bank.account_updated', {
    key: `bank.account_updated:${id(user._id)}:${action}:${Date.now()}`,
    entityId: user._id,
    clientId: user._id,
    matchKeys: [`user:${id(user._id)}`],
    details: { action, accountId: accountId ? String(accountId) : '', ...(originSurface ? { originSurface } : {}) },
  });
};

const STOP_CHOICES = Object.entries(ACTIONS)
  .filter(([, meta]) => meta.canStop && !meta.aliasOf && !meta.hidden)
  .map(([key, meta]) => ({ key, label: meta.label }));

module.exports = {
  FOLDERS,
  STOP_CHOICES,
  ACTIONS,
  TRIGGER_ALIASES,
  normalizeTriggerKey,
  expandTriggerAliases,
  enabled,
  emitAction,
  invoiceCreated,
  paymentReceived,
  projectCompleted,
  planStarted,
  whatsappAdReceived,
  broadcastSent,
  reservationStartRequested,
  packageStartRequested,
  checkoutAbandoned,
  projectCreated,
  startRequestClosed,
  reservationCreated,
  reservationExpired,
  finalMessageStarted,
  finalMessageStopped,
  leadCreated,
  clientAccountCreated,
  leadProposalSent,
  leadMessageSent,
  uploadCompleted,
  uploadDownloaded,
  hasActiveTrail,
  orderUpiPending,
  invoiceResent,
  invoiceManualReminder,
  planRequested,
  planWorkUpdated,
  planUploadStage,
  planUploadUpdated,
  planPaymentRejected,
  planPurchased,
  projectCancelled,
  projectDeactivated,
  projectUpgraded,
  projectUpgradeStarted,
  projectUpgradeCompleted,
  projectStepUpdated,
  installmentDue,
  packagePurchased,
  reservationExtended,
  planExpired,
  commentPosted,
  commentApproved,
  walletRecharged,
  planClosed,
  userSignedIn,
  userSignedUp,
  userProfileUpdated,
  userProfileCompleted,
  clientFormLinkSubmitted,
  accountUpdated,
  ticketUpdated,
  previewUpdated,
  subscriptionUpdated,
  bankAccountUpdated,
};

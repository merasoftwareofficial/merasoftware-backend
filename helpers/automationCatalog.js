const { SELECTABLE_LEAD_STATUSES, leadStatusLabel } = require('./leadStatuses');

/**
 * Single Source of Truth (SSOT) catalog for Automated Message System Conditions & System Actions.
 * Served live via GET /api/auto-reply/actions (both `view=catalog` and full view) so the admin
 * form and backend rule compiler/worker always share one authoritative definition.
 */

const leadStageOptions = () =>
  SELECTABLE_LEAD_STATUSES.map(value => ({ value, label: leadStatusLabel(value) }));

const CONDITION_CATALOG = [
  {
    key: 'any',
    ruleKey: 'anytime',
    label: 'No extra condition (always run)',
    group: 'General',
    description: 'Runs unconditionally whenever the trigger fires.',
    entityTypes: ['*'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'not_stopped',
    ruleKey: 'not_stopped',
    label: 'None of the "Stop when" events happened yet',
    group: 'General',
    description: 'True when none of your selected "Stop when" events occurred before the wait time ended.',
    entityTypes: ['*'],
    usableIn: ['escalation'],
  },
  {
    key: 'unpaid',
    ruleKey: 'unpaid',
    label: 'Payment is still unpaid',
    group: 'Payments & Invoices',
    description: 'True when the invoice or order still has an unpaid balance (and no UPI approval is pending).',
    entityTypes: ['invoice', 'order'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'pending_approval',
    ruleKey: 'pending_approval',
    label: 'UPI submitted — waiting for admin approval',
    group: 'Payments & Invoices',
    description: 'True when a client-submitted payment is waiting for admin verification.',
    entityTypes: ['invoice', 'order'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'paid',
    ruleKey: 'paid',
    label: 'Payment is already paid',
    group: 'Payments & Invoices',
    description: 'True when the linked invoice or order is fully paid.',
    entityTypes: ['invoice', 'order'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'installment_due',
    ruleKey: 'installment_due',
    label: 'Installment is due (unpaid)',
    group: 'Payments & Invoices',
    description: 'True when the current milestone installment is due and unpaid.',
    entityTypes: ['invoice', 'order'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'has_grace_period',
    ruleKey: 'has_grace_period',
    label: 'Package has a grace period',
    group: 'Payments & Invoices',
    description: 'True when the linked package or plan has an unpaid grace period (grace days > 0).',
    entityTypes: ['invoice', 'order'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'within_grace_period',
    ruleKey: 'within_grace_period',
    label: 'Only while grace period is active',
    group: 'Payments & Invoices',
    description: 'True when the package has a grace period and the grace end date has not passed yet (auto-stops repeats when grace ends).',
    entityTypes: ['invoice', 'order'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'upload_pending',
    ruleKey: 'upload_pending',
    label: 'Client data upload is pending',
    group: 'Data Uploads & Plans',
    description: 'True when the client still has pending data/file uploads in this project or plan cycle.',
    entityTypes: ['invoice', 'order'],
    usableIn: ['reminder', 'escalation'],
  },
  {
    key: 'progress_min',
    ruleKey: 'anytime',
    label: 'Project progress is at least (%)',
    group: 'Projects',
    description: 'True when project completion percentage is greater than or equal to the threshold.',
    entityTypes: ['order'],
    requiresFeature: 'progress',
    usableIn: ['reminder', 'escalation'],
    valueConfig: { min: 0, max: 100, defaultVal: 50, unit: '%' },
  },
  {
    key: 'progress_max',
    ruleKey: 'anytime',
    label: 'Project progress is at most (%)',
    group: 'Projects',
    description: 'True when project completion percentage is less than or equal to the threshold.',
    entityTypes: ['order'],
    requiresFeature: 'progress',
    usableIn: ['reminder', 'escalation'],
    valueConfig: { min: 0, max: 100, defaultVal: 50, unit: '%' },
  },
  {
    key: 'limit_min',
    ruleKey: 'anytime',
    label: 'Portal upload limit remaining is at least',
    group: 'Data Uploads & Plans',
    description: 'True when remaining portal upload allowance is at least the specified count.',
    entityTypes: ['invoice', 'order'],
    requiresFeature: 'limit',
    usableIn: ['reminder', 'escalation'],
    valueConfig: { min: 0, max: 1000, defaultVal: 1 },
  },
  {
    key: 'limit_max',
    ruleKey: 'anytime',
    label: 'Portal upload limit remaining is at most',
    group: 'Data Uploads & Plans',
    description: 'True when remaining portal upload allowance is at most the specified count.',
    entityTypes: ['invoice', 'order'],
    requiresFeature: 'limit',
    usableIn: ['reminder', 'escalation'],
    valueConfig: { min: 0, max: 1000, defaultVal: 2 },
  },
];

function buildSystemActionCatalog() {
  const stages = leadStageOptions();
  const defaultStage = stages[0]?.value || 'Contacted';

  return [
    {
      key: 'stage.continue',
      label: 'Move to Next Stage (Send another message sequence)',
      group: 'Trail Flow',
      description: 'Starts the selected sub-stage below so you can send a new instant message or follow-up reminders after waiting.',
      entityTypes: ['*'],
      usableIn: ['escalation'],
      controls: [],
    },
    {
      key: 'plan.deactivation_countdown',
      label: 'Start Plan Deactivation Countdown (Service Plans Only)',
      group: 'Plans & Services',
      description: 'Gives the client your chosen number of days to act before their service plan is paused or expired (shows a countdown warning on their portal). Not for one-time projects.',
      entityTypes: ['invoice', 'order'],
      emitsTrigger: 'plan.expired',
      usableIn: ['escalation', 'stage_start'],
      controls: [
        { key: 'graceDays', label: 'Countdown duration', type: 'number', min: 1, max: 90, defaultVal: 3, unit: 'days' },
        {
          key: 'finalStatus',
          label: 'When countdown finishes',
          type: 'select',
          defaultVal: 'expired',
          options: [
            { value: 'expired', label: 'Mark Plan Expired (blocks uploads)' },
            { value: 'paused', label: 'Pause Plan (blocks uploads until resumed)' },
          ],
        },
        { key: 'showPortalBanner', label: 'Show countdown banner on client portal', description: 'Displays a live countdown banner on the client portal (e.g., "15 days left before plan deactivation") so the client knows to take action.', type: 'boolean', defaultVal: true },
        { key: 'autoRecoverOnStop', label: 'Cancel countdown if any "Stop when" event happens', description: 'Automatically cancels and removes the deactivation countdown if the client completes any "Stop when" event (such as paying or uploading data).', type: 'boolean', defaultVal: true },
      ],
    },
    {
      key: 'plan.pause',
      label: 'Pause Service Plan immediately',
      group: 'Plans & Services',
      description: 'Blocks portal data uploads for this service plan until resumed.',
      entityTypes: ['invoice', 'order'],
      usableIn: ['escalation', 'stage_start'],
      controls: [
        { key: 'autoRecoverOnStop', label: 'Auto-resume plan if any "Stop when" event happens', type: 'boolean', defaultVal: true },
      ],
    },
    {
      key: 'plan.expire',
      label: 'Expire Service Plan immediately',
      group: 'Plans & Services',
      description: 'Marks this service plan as Expired on the client portal and blocks uploads.',
      entityTypes: ['invoice', 'order'],
      emitsTrigger: 'plan.expired',
      usableIn: ['escalation', 'stage_start'],
      controls: [
        { key: 'autoRecoverOnStop', label: 'Auto-reactivate if any "Stop when" event happens', type: 'boolean', defaultVal: false },
      ],
    },
    {
      key: 'plan.stop_renewal',
      label: 'Turn Off Auto-Renewal',
      group: 'Plans & Services',
      description: 'Stops future automatic renewals for this service plan.',
      entityTypes: ['invoice', 'order'],
      usableIn: ['escalation', 'stage_start'],
      controls: [],
    },
    {
      key: 'lead.create',
      label: 'Create New Lead (if not existing)',
      group: 'Leads & CRM',
      description: 'Creates a lead for this contact if no active lead exists yet.',
      entityTypes: ['*'],
      usableIn: ['escalation', 'stage_start'],
      controls: [
        { key: 'stage', label: 'Initial lead stage', type: 'select', defaultVal: defaultStage, options: stages },
        { key: 'note', label: 'Initial note', type: 'text', defaultVal: '', maxLength: 300, placeholder: 'Optional follow-up note…' },
      ],
    },
    {
      key: 'lead.change_stage',
      label: 'Change Lead Stage',
      group: 'Leads & CRM',
      description: 'Updates the linked lead stage and records an automatic follow-up entry.',
      entityTypes: ['*'],
      usableIn: ['escalation', 'stage_start'],
      controls: [
        { key: 'stage', label: 'Target lead stage', type: 'select', defaultVal: defaultStage, options: stages },
      ],
    },
    {
      key: 'lead.add_note',
      label: 'Add Lead Follow-up Note',
      group: 'Leads & CRM',
      description: 'Appends a rendered follow-up note on the linked lead record.',
      entityTypes: ['*'],
      usableIn: ['escalation', 'stage_start'],
      controls: [
        { key: 'note', label: 'Follow-up note', type: 'text', defaultVal: '', maxLength: 500, placeholder: 'Write note (supports {{name}}, {{planName}}…)…' },
      ],
    },
    {
      key: 'offer.subscribe',
      label: 'Add Client / Lead to Offer Subscription',
      group: 'Leads & CRM',
      description: 'Adds the client (keeping Won status) or lead to Offer Subscription by setting offerSubscribedAt, so they receive future Offer Campaigns. Skips anyone already subscribed or opted out.',
      entityTypes: ['*'],
      usableIn: ['escalation', 'stage_start'],
      controls: [],
    },
    {
      key: 'reminders.stop_all',
      label: 'Stop All Other Scheduled Reminders',
      group: 'Trail Flow',
      description: 'Cancels all other pending reminders for this order/lead (including any repeat reminders from this trail).',
      entityTypes: ['*'],
      usableIn: ['escalation', 'stage_start'],
      controls: [],
    },
  ];
}

const CONDITION_KEYS = new Set(CONDITION_CATALOG.map(c => c.key));
const SYSTEM_ACTION_CATALOG = buildSystemActionCatalog();
const SYSTEM_ACTION_KEYS = new Set(SYSTEM_ACTION_CATALOG.map(a => a.key));

function getAutomationCatalog() {
  return {
    conditions: CONDITION_CATALOG,
    systemActions: buildSystemActionCatalog(),
  };
}

module.exports = {
  CONDITION_CATALOG,
  CONDITION_KEYS,
  SYSTEM_ACTION_CATALOG,
  SYSTEM_ACTION_KEYS,
  buildSystemActionCatalog,
  getAutomationCatalog,
};

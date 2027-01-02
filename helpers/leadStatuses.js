// Single Source of Truth (SSOT) for Lead & Client categories.
// Identity (Lead vs Client) is determined solely by `lead.convertedToUserId != null`.
// Both Leads and Clients share the same `lead.status` category field.
const INQUIRY = "Inquiry"; // system-only: WhatsApp Auto Reply or unnamed Not Interested comeback
const CONTACTED = "Contacted"; // displayed as "Ongoing" (default for both Leads and Clients)
const RESERVATION = "Reservation"; // system-only: active website offer reservation; expires to NotNow
const OFFER_SUBSCRIPTION = "OfferSubscription"; // displayed as "Subscribed"; set on offer subscription
const NO_ANSWER = "NoAnswer"; // displayed as "No Answer"; call rang, not picked up
const UNREACHABLE = "Unreachable"; // displayed as "Unavailable"; switched off / out of network / service off
const NOT_NOW = "NotNow"; // displayed as "Not Now"; non-marketable for Clients
const NOT_INTERESTED = "NotInterested"; // displayed as "Defaulter"; migrated existing leads to Dead before renaming Dead
const INCAPABLE = "Incapable"; // displayed as "Incapable"; unable to take on the client's or lead's work
const NEGATIVE = "Negative"; // triggers Final Message countdown -> Dead ("Not Interested") on no reply
const UNSUBSCRIBED = "Unsubscribed"; // opt-out (STOP / unsubscribe link); marketing blocked
const DEAD = "Dead"; // displayed as "Not Interested"; Final Message end-state or admin choice; number hard-blocked
const WRONG = "Wrong"; // Leads-only: displayed as "Mismatched"; wrong person / number mismatch; number hard-blocked

// Per-offer purchase stage only (offerTargetModel.stage) and historical timeline badges.
const WON = "Won"; // displayed as "Matured" on offer targets & historical notes
const PROPOSAL_SENT = "Proposal Sent"; // permanent flag (proposalSentAt) + historical follow-up badge
const HISTORICAL_BADGES = [WON, PROPOSAL_SENT, "Positive", "Active", "Lazy", "Tough", "Unhappy"];

// Active unified categories stored on `lead.status`.
const LEAD_STATUSES = [INQUIRY, CONTACTED, RESERVATION, OFFER_SUBSCRIPTION, NO_ANSWER, UNREACHABLE, NOT_NOW, NOT_INTERESTED, INCAPABLE, NEGATIVE, UNSUBSCRIBED, DEAD, WRONG];
const LEAD_CATEGORIES = LEAD_STATUSES;
const SELECTABLE_LEAD_STATUSES = [CONTACTED, OFFER_SUBSCRIPTION, NO_ANSWER, UNREACHABLE, NOT_NOW, NOT_INTERESTED, INCAPABLE, NEGATIVE, UNSUBSCRIBED, DEAD, WRONG];
const CLIENT_CATEGORIES = [CONTACTED, OFFER_SUBSCRIPTION, NOT_NOW, NOT_INTERESTED, INCAPABLE, NEGATIVE, UNSUBSCRIBED, DEAD];
const SELECTABLE_CLIENT_CATEGORIES = CLIENT_CATEGORIES;
const FOLLOW_UP_BADGES = [...LEAD_STATUSES, ...HISTORICAL_BADGES];

const DEFAULT_LEAD_STATUS = CONTACTED;
const DEFAULT_CLIENT_CATEGORY = CONTACTED;
// Only these initial stages send the "New lead welcome" message / auto-event when an admin adds a lead.
const NEW_LEAD_WELCOME_STATUSES = [CONTACTED, OFFER_SUBSCRIPTION];

// A new request merges into an existing open lead in one of these categories.
const OPEN_LEAD_STATUSES = [CONTACTED, OFFER_SUBSCRIPTION, NO_ANSWER, UNREACHABLE, NOT_NOW];
// Categories where a confirmed name is optional.
const NAME_OPTIONAL_STATUSES = [INQUIRY, CONTACTED, RESERVATION, OFFER_SUBSCRIPTION, NO_ANSWER, UNREACHABLE, NOT_NOW, NOT_INTERESTED, INCAPABLE, NEGATIVE, UNSUBSCRIBED, DEAD, WRONG];
// Broadcast's Proposal Sent group: proposalSentAt + one of these open categories.
const PROPOSAL_GROUP_STATUSES = [CONTACTED, OFFER_SUBSCRIPTION];
// Never marketed to in general 1-to-1 / auto-marketing (helpers/leadContactBlock.js).
const NO_MARKETING_STATUSES = [UNSUBSCRIBED, DEAD, WRONG];
// Client categories eligible for general auto-marketing.
const MARKETABLE_CLIENT_CATEGORIES = [null, CONTACTED, OFFER_SUBSCRIPTION];

// Per-offer stages (models/offerTargetModel.js).
const OFFER_STAGES = [CONTACTED, RESERVATION, NOT_NOW, NEGATIVE, WON];
const SELECTABLE_OFFER_STAGES = [CONTACTED, NEGATIVE];

const CATEGORY_META = {
  [INQUIRY]: { label: "Inquiry", tone: "pending", systemOnly: true, leadOnly: true, marketable: true },
  [CONTACTED]: { label: "Ongoing", tone: "pending", systemOnly: false, leadOnly: false, marketable: true },
  [RESERVATION]: { label: "Reservation", tone: "pending", systemOnly: true, leadOnly: true, marketable: true },
  [OFFER_SUBSCRIPTION]: { label: "Subscribed", tone: "pending", systemOnly: false, leadOnly: false, marketable: true },
  [NO_ANSWER]: { label: "No Answer", tone: "pending", systemOnly: false, leadOnly: true, marketable: true },
  [UNREACHABLE]: { label: "Unavailable", tone: "pending", systemOnly: false, leadOnly: true, marketable: true },
  [NOT_NOW]: { label: "Not Now", tone: "pending", systemOnly: false, leadOnly: false, marketable: false },
  [NOT_INTERESTED]: { label: "Defaulter", tone: "neutral", systemOnly: false, leadOnly: false, marketable: false },
  [INCAPABLE]: { label: "Incapable", tone: "neutral", systemOnly: false, leadOnly: false, marketable: false },
  [NEGATIVE]: { label: "Negative", tone: "error", systemOnly: false, leadOnly: false, marketable: false },
  [UNSUBSCRIBED]: { label: "Unsubscribed", tone: "neutral", systemOnly: false, leadOnly: false, marketable: false },
  [DEAD]: { label: "Not Interested", tone: "neutral", systemOnly: false, leadOnly: false, marketable: false },
  [WRONG]: { label: "Mismatched", tone: "neutral", systemOnly: false, leadOnly: true, marketable: false },
  [WON]: { label: "Matured", tone: "success", systemOnly: true, leadOnly: false, marketable: false },
  [PROPOSAL_SENT]: { label: "Proposal Sent", tone: "pending", systemOnly: true, leadOnly: false, marketable: false },
};

const leadStatusLabel = (status) => CATEGORY_META[status]?.label || status || "Ongoing";
const toOption = (value) => ({
  value,
  label: leadStatusLabel(value),
  ...(CATEGORY_META[value] ? {
    tone: CATEGORY_META[value].tone,
    systemOnly: Boolean(CATEGORY_META[value].systemOnly),
    leadOnly: Boolean(CATEGORY_META[value].leadOnly),
    attributeManaged: Boolean(CATEGORY_META[value].attributeManaged),
  } : {}),
});

/** Full SSOT category configuration for Portal & Website UIs. */
const leadCategoryConfig = () => ({
  defaultCategory: DEFAULT_LEAD_STATUS,
  categories: LEAD_STATUSES.map(toOption),
  selectableLeadCategories: SELECTABLE_LEAD_STATUSES.map(toOption),
  selectableClientCategories: SELECTABLE_CLIENT_CATEGORIES.map(toOption),
  labels: Object.fromEntries(FOLLOW_UP_BADGES.map((value) => [value, leadStatusLabel(value)])),
});

/** Choices for the website's offer people panel (merasoftware offer-targets-panel.tsx). */
const offerPanelOptions = () => ({
  labels: Object.fromEntries(FOLLOW_UP_BADGES.map((value) => [value, leadStatusLabel(value)])),
  stages: SELECTABLE_OFFER_STAGES.map(toOption),
  allStages: OFFER_STAGES.map(toOption),
  categories: CLIENT_CATEGORIES.map(toOption),
  behaviours: CLIENT_CATEGORIES.map(toOption),
  leadCategories: LEAD_CATEGORIES.map(toOption),
});

/** What a client who referred this lead may see. Internal categories stay private. */
const referredLeadStatus = (leadOrStatus, isClient = false) => {
  const converted = typeof leadOrStatus === "object" && leadOrStatus !== null
    ? Boolean(leadOrStatus.convertedToUserId)
    : Boolean(isClient);
  const status = typeof leadOrStatus === "object" && leadOrStatus !== null
    ? leadOrStatus.status
    : leadOrStatus;
  if (converted || status === WON) return "Matured";
  if ([NOT_INTERESTED, INCAPABLE, NEGATIVE, DEAD, WRONG].includes(status)) return "Closed";
  return "In progress";
};

module.exports = {
  INQUIRY, RESERVATION, OFFER_SUBSCRIPTION, NO_ANSWER, UNREACHABLE, UNSUBSCRIBED, CONTACTED, NOT_NOW, NOT_INTERESTED, INCAPABLE, NEGATIVE, DEAD, WRONG, WON, PROPOSAL_SENT,
  LEAD_CATEGORIES, LEAD_STATUSES, SELECTABLE_LEAD_STATUSES, CLIENT_CATEGORIES, SELECTABLE_CLIENT_CATEGORIES,
  FOLLOW_UP_BADGES, DEFAULT_LEAD_STATUS, DEFAULT_CLIENT_CATEGORY, NEW_LEAD_WELCOME_STATUSES, OPEN_LEAD_STATUSES, NAME_OPTIONAL_STATUSES,
  PROPOSAL_GROUP_STATUSES, NO_MARKETING_STATUSES, MARKETABLE_CLIENT_CATEGORIES,
  OFFER_STAGES, SELECTABLE_OFFER_STAGES, leadStatusLabel, leadCategoryConfig, offerPanelOptions, referredLeadStatus,
  // Backward-compatible aliases during transition
  CLIENT_BEHAVIOURS: CLIENT_CATEGORIES,
  DEFAULT_CLIENT_BEHAVIOUR: DEFAULT_CLIENT_CATEGORY,
  MARKETABLE_CLIENT_BEHAVIOURS: MARKETABLE_CLIENT_CATEGORIES,
};

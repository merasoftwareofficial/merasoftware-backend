// Built-in templates: every action's wording, details and data mapping live in
// emailDefinitions.js. This file copies that wording once into the database as the action's
// editable system template ("Standard"), resets it, fills templates for one mail, and converts
// templates and reviews to and from the visual editor's documents.
const mongoose = require('mongoose');
const { EmailTemplate } = require('../models/emailControlModel');
const { byKey } = require('./emailCatalog');
const { definitions } = require('./emailDefinitions');
const { render, compose, placeholders, withRequiredLinks, asObject } = require('./emailMarkup');
const { markupToDoc, subjectToDoc, docToMarkup, docToSubject } = require('./emailDoc');

const SYSTEM_NAME = 'Standard';
// The name a mail reviewed before it was prepared carries (the lead form's popup).
const REVIEWED_NAME = 'Reviewed in popup';
const hasSystemTemplate = event => Object.prototype.hasOwnProperty.call(definitions, event);

const REMINDER_AUTOMATED_VARIABLES = {
  name: { label: 'Client name', sample: 'Rahul Sharma' },
  package: { label: 'Package / Plan', sample: 'Monthly Growth Plan' },
  plan: { label: 'Plan', sample: 'Monthly Growth Plan' },
  planName: { label: 'Plan name', sample: 'Monthly Growth Plan' },
  packageName: { label: 'Package name', sample: 'Monthly Growth Plan' },
  project: { label: 'Project name', sample: 'Website Redesign' },
  amount: { label: 'Amount', sample: '₹4,999' },
  price: { label: 'Price', sample: '₹4,999' },
  invoiceNumber: { label: 'Invoice number', sample: 'INV-2026-0042' },
  period: { label: 'Billing period', sample: '1 month' },
  duration: { label: 'Duration', sample: '1 month' },
  dueDate: { label: 'Due date', sample: '15 Dec 2026' },
  graceDays: { label: 'Grace days', sample: '7', hint: 'Unpaid grace days from the package/plan (0 if none)' },
  graceEndDate: { label: 'Grace end date', sample: '22 Dec 2026', hint: 'Due date plus grace days' },
  progress: { label: 'Progress %', sample: '60%' },
  remainingLimit: { label: 'Upload limit left', sample: '2' },
  workStatus: { label: 'Work status (Progress / Limit)', sample: '45% completed with 12 updates remaining' },
  rejectionReason: { label: 'Rejection reason', sample: 'UTR number did not match bank statement' },
  reason: { label: 'Reason', sample: 'UTR number did not match bank statement' },
  deactivationDays: { label: 'Deactivation days left', sample: '3' },
  deactivationDate: { label: 'Deactivation date', sample: '25 Dec 2026' },
  startDate: { label: 'Project / Plan start date', sample: '1 Nov 2026' },
  inactiveDays: { label: 'Days since project start (number)', sample: '45' },
  remainingDays: { label: 'Remaining days', sample: '3 days' },
  elapsedDays: { label: 'Elapsed days', sample: '2 days' },
  link: { label: 'Action link', sample: 'https://merasoftware.com/portal' },
  invoiceLink: { label: 'Invoice link', sample: 'https://merasoftware.com/invoice/sample' },
  portalLink: { label: 'Portal link', sample: 'https://merasoftware.com/portal' },
  planLink: { label: 'Plan link', sample: 'https://merasoftware.com/plan/sample' },
  projectLink: { label: 'Project link', sample: 'https://merasoftware.com/project/sample' },
  upgradeLink: { label: 'Upgrade link', sample: 'https://merasoftware.com/project-details/123/upgrades/456' },
  workType: { label: 'Upgrade work type', sample: 'UI & Backend' },
  services: { label: 'Upgrade services', sample: '• Faster loading\n• New header' },
  packageLink: { label: 'Package link', sample: 'https://merasoftware.com/package/sample' },
  orderLink: { label: 'Order link', sample: 'https://merasoftware.com/project/sample' },
  email: { label: 'Email', sample: 'rahul@example.com' },
  phone: { label: 'Phone', sample: '+91 98765 43210' },
  customerName: { label: 'Customer name', sample: 'Rahul Sharma' },
  customerEmail: { label: 'Customer email', sample: 'rahul@example.com' },
  clientCredentials: {
    label: 'Client Credentials',
    sample: '1. *Mera Software Website*\n   Username: rahul@example.com\n   Password: ••••••••\n   Login URL: https://merasoftware.com/login',
  },
};

function variablesFor(event) {
  if (hasSystemTemplate(event)) return { variables: definitions[event].variables, blocks: definitions[event].blocks };
  if (event === 'reminder.automated') return { variables: REMINDER_AUTOMATED_VARIABLES, blocks: {} };
  return { variables: {}, blocks: {} };
}

/** What the template editors show per action: variables (with an example), blocks, and the kind of built-in. */
function catalogFor(events) {
  return Object.fromEntries(events.map(({ key }) => {
    const { variables, blocks } = variablesFor(key);
    return [key, {
      system: hasSystemTemplate(key),
      variables: Object.entries(variables).map(([name, { label, hint, sample }]) => ({ key: name, label, ...(hint ? { hint } : {}), ...(sample ? { sample } : {}) })),
      blocks: Object.entries(blocks).map(([name, { label, hint }]) => ({ key: name, label, ...(hint ? { hint } : {}) })),
    }];
  }));
}

function sampleContext(event) {
  const { variables, blocks } = variablesFor(event);
  return {
    values: Object.fromEntries(Object.entries(variables).map(([key, { sample }]) => [key, sample])),
    blocks: Object.fromEntries(Object.entries(blocks).map(([key, { sample }]) => [key, sample()])),
  };
}

function validateTemplateVariables(event, subject, text) {
  const { variables, blocks } = variablesFor(event);
  const unknown = placeholders(`${subject}\n${text}`).filter(key => !Object.prototype.hasOwnProperty.call(variables, key) && !Object.prototype.hasOwnProperty.call(blocks, key));
  if (unknown.length) throw new Error(`Unknown variable for this action: ${unknown.map(key => `{{${key}}}`).join(', ')}`);
  for (const key of Object.keys(blocks)) {
    if (placeholders(subject).includes(key)) throw new Error(`{{${key}}} is a section and cannot be used in the subject`);
    const misplaced = String(text).split(/\r?\n/).some(line => placeholders(line).includes(key) && !new RegExp(`^\\s*\\{\\{\\s*${key}\\s*\\}\\}\\s*$`).test(line));
    if (misplaced) throw new Error(`{{${key}}} is a section; put it on its own line`);
  }
}

/**
 * The conditional updates that move an action's Standard copy to its current wording. A copy still holding
 * wording this action shipped before is upgraded; a copy the owner edited never matches, so it stays exactly
 * as the owner wrote it. One list serves systemTemplate (one action) and ensureSystemTemplates (all of them).
 */
function wordingUpgrades(event) {
  const filter = { event, system: true };
  const { subject, text, replaces, replaceUntouched } = definitions[event];
  const upgrades = [];
  if (replaces?.length) upgrades.push({ filter: { ...filter, text: { $in: replaces } }, set: { text } });
  if (replaceUntouched) upgrades.push({ filter: { ...filter, subject: replaceUntouched.subject, text: replaceUntouched.text }, set: { text } });
  return upgrades;
}

/** The action's editable built-in template, created from the original on first use. */
async function systemTemplate(event) {
  if (!hasSystemTemplate(event)) return null;
  const filter = { event, system: true };
  const { subject, text } = definitions[event];
  for (const { filter: older, set } of wordingUpgrades(event)) await EmailTemplate.updateOne(older, { $set: set });
  try {
    return await EmailTemplate.findOneAndUpdate(filter, { $setOnInsert: { name: SYSTEM_NAME, subject, text } }, { upsert: true, new: true }).lean();
  } catch (error) {
    // Two first uses at once: the unique index lets one insert win.
    if (error.code === 11000) return EmailTemplate.findOne(filter).lean();
    throw error;
  }
}

// The Email Templates page calls this on every open and refresh, so it must not cost a database call (and a
// changed updatedAt) per action. Same wording upgrades and first-use creation as systemTemplate, batched:
// the upgrades in one write, then only the actions that have no Standard copy yet are created. An existing
// copy is never rewritten, so an admin's loaded template revision (updatedAt) stays valid across refreshes.
async function ensureSystemTemplates(application) {
  await EmailTemplate.deleteMany({ event: 'offer.reserved' });
  const events = Object.keys(definitions).filter(event => byKey.get(event)?.application === application);
  const upgrades = events.flatMap(wordingUpgrades).map(({ filter, set }) => ({ updateOne: { filter, update: { $set: set } } }));
  if (upgrades.length) await EmailTemplate.bulkWrite(upgrades, { ordered: true });
  const have = new Set((await EmailTemplate.find({ system: true, event: { $in: events } }).select('event').lean()).map(row => row.event));
  const creates = events.filter(event => !have.has(event)).map(event => ({ updateOne: { filter: { event, system: true },
    update: { $setOnInsert: { name: SYSTEM_NAME, subject: definitions[event].subject, text: definitions[event].text } }, upsert: true } }));
  if (!creates.length) return;
  try { await EmailTemplate.bulkWrite(creates, { ordered: false }); }
  catch (error) {
    // Two first uses at once: the unique index lets one insert win; the others find it already there.
    const rejected = error?.writeErrors || error?.result?.getWriteErrors?.() || [];
    if (!(error?.code === 11000 || (rejected.length && rejected.every(entry => (entry.code ?? entry.err?.code) === 11000)))) throw error;
  }
}

/** The template a choice means. An id must belong to the action; no id means its system template. */
async function resolveTemplate(event, templateId) {
  if (!templateId) return systemTemplate(event);
  const template = mongoose.isValidObjectId(templateId) && await EmailTemplate.findOne({ _id: templateId, event }).lean();
  if (!template) throw new Error('Choose a template for this action');
  return template;
}

async function resetSystemTemplate(id) {
  const current = mongoose.isValidObjectId(id) && await EmailTemplate.findById(id).lean();
  if (!current) throw new Error('Template not found');
  if (!current.system) throw new Error('Only built-in templates can be reset');
  const { subject, text } = definitions[current.event];
  return EmailTemplate.findByIdAndUpdate(current._id, { $set: { subject, text } }, { new: true }).lean();
}

/** Fills a template for one mail: the reviewable text plus the HTML and plain parts sent. */
function composeTemplate(template, values, blocks, requiredLinks = []) {
  const text = withRequiredLinks(render(template.text, values, blocks), requiredLinks);
  const mail = compose(text, blocks);
  return { sourceTemplateId: template._id, templateName: template.name, subject: render(template.subject, values, {}, { plain: true }), text, html: mail.html, plain: mail.text };
}

// --- Visual editor (emailDoc.js) -------------------------------------------------------
const keysOf = event => {
  const { variables, blocks } = variablesFor(event);
  return { variables: Object.keys(variables), blocks: Object.keys(blocks) };
};
/** A template as the editor needs it: its text and subject as documents. */
function templateWithDocs(template) {
  const keys = keysOf(template.event);
  return { ...template, doc: markupToDoc(template.text, keys), subjectDoc: subjectToDoc(template.subject, keys) };
}
/** Template fields from the editor's documents; plain text from older clients is kept. */
function templateFromEditor(event, body) {
  const keys = keysOf(event);
  return {
    name: body.name,
    subject: body.subjectDoc ? docToSubject(body.subjectDoc, keys) : body.subject,
    text: body.doc ? docToMarkup(body.doc, keys) : body.text,
  };
}
/**
 * The chips a review offers: its action's allowed details and sections, including empty optional values. A reviewed
 * text is filled with the same values (emailController.reviewedMail).
 */
function reviewFields(event, values, blocks) {
  const { variables, blocks: sections } = variablesFor(event);
  return {
    variables: Object.entries(variables).map(([key, definition]) => ({ key, label: definition.label, ...(definition.hint ? { hint: definition.hint } : {}), value: String(asObject(values)[key] ?? '') })),
    blocks: Object.entries(sections).map(([key, definition]) => ({ key, label: definition.label, ...(definition.hint ? { hint: definition.hint } : {}) })),
  };
}
const fieldKeys = fields => ({ variables: fields.variables.map(row => row.key), blocks: fields.blocks.map(row => row.key) });
/** A review as the editor needs it: its text as a document and the chips it may use. */
function reviewWithDoc(event, text, values, blocks) {
  const fields = reviewFields(event, values, blocks);
  return { doc: markupToDoc(text, fieldKeys(fields)), editorFields: fields };
}
/** Reviewed text from the editor's document; plain text from older clients is kept. */
function reviewTextFromEditor(event, body, values, blocks) {
  return body.doc ? docToMarkup(body.doc, fieldKeys(reviewFields(event, values, blocks))) : body.text;
}
function reviewSubjectFromEditor(event, body, values) {
  return body.subjectDoc ? render(docToSubject(body.subjectDoc, keysOf(event)), values, {}, { plain: true }) : body.subject;
}
async function templateOptions(event) {
  await systemTemplate(event);
  const rows = await EmailTemplate.find({ event }).sort({ system: -1, name: 1 }).select('name system').lean();
  return rows.map(row => ({ id: String(row._id), name: row.name, system: !!row.system }));
}
async function editableReview(draft, template) {
  const original = template || (draft.sourceTemplateId && await EmailTemplate.findOne({ _id: draft.sourceTemplateId, event: draft.event }).lean());
  if (!original || draft.delivery?.lockedAt || (draft.status && draft.status !== 'pending')) return {};
  const source = templateWithDocs(original);
  const preview = composeTemplate(original, draft.values, draft.blocks, draft.requiredLinks);
  return { templateDoc: source.doc, templateSubjectDoc: source.subjectDoc, selectedTemplateId: String(original._id), templateRevision: original.updatedAt,
    templateLabel: original.name, templatePreviewHtml: preview.html, templatePreviewSubject: preview.subject,
    editorFields: reviewFields(draft.event, draft.values, draft.blocks) };
}

/** The action's mail data ({ to, values, blocks, attachments }), or null without a recipient. */
function buildTemplatedMail(event, ...args) {
  if (typeof definitions[event]?.build !== 'function') throw new Error(`${event} has no mail builder`);
  return definitions[event].build(...args);
}

module.exports = {
  REVIEWED_NAME, hasSystemTemplate, catalogFor, sampleContext, validateTemplateVariables,
  systemTemplate, ensureSystemTemplates, resolveTemplate, resetSystemTemplate, composeTemplate, buildTemplatedMail,
  templateWithDocs, templateFromEditor, reviewWithDoc, reviewTextFromEditor, reviewSubjectFromEditor, templateOptions, editableReview,
};

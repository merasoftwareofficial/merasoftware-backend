const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const Catalogue = require('../models/salesCatalogueModel');
const Product = require('../models/productModel');
const Draft = require('../models/packageDraftModel');
const { KEY_PATTERN, getProjectCategory } = require('./projectCategories');
const { sellableFeatureFilter, featureLines } = require('./featureCatalogue');
const { MAX_PROJECT_FILES_PER_UPLOAD } = require('../config/uploadLimits');
const { buildInstallments, buildAdvanceInstallments } = require('./projectInstallments');
const { parsePaymentDueDays, parseGraceEndAction } = require('./paymentDueDate');

const safeId = value => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 80 && !['constructor', 'prototype', '__proto__'].includes(value);
const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };

// Only packages created by an admin exist; there are no built-in defaults.
async function readPackages() {
  const row = await Catalogue.findById('packages').lean();
  return Object.values(row ? row.packages : {})
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}
// IDs are permanent identities: packages, working copies and deleted-package
// tombstones all reserve their link so customer history never points at a new
// package with an old ID.
async function reservedPackageIds() {
  const [packages, catalogue] = await Promise.all([readPackages(), Catalogue.findById('packages').select('retiredPackageIds').lean()]);
  return new Set([...packages.map(item => item.id), ...Object.keys(catalogue?.retiredPackageIds || {})]);
}
const cleanText = (value, max, label) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(`Enter a valid ${label}`);
  return value.trim();
};
// The package page design (website src/lib/package-design.ts, same limits). The website shows it on
// /package/<id>; it never changes price or scope, so it stays out of the quote key like pages.
const DESIGN_FIELDS = { eyebrow: [100, true], heading: [160, true], headingHighlight: [120, false], supportingLine: [200, false],
  subheading: [160, true], tagline: [100, true], badge: [60, true], priceDescription: [200, true], ctaLabel: [80, true], contactHref: [500, true] };
const contactLink = value => /^mailto:[^\s?]+@[^\s?]+(?:\?.*)?$/.test(value) || /^tel:\+?[\d\s()-]{5,30}$/.test(value)
  || (() => { try { return new URL(value).protocol === 'https:'; } catch { return false; } })();
function validateDesign(raw) {
  if (raw === undefined || raw === null) return undefined; // Packages saved before page design existed.
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !DESIGN_FIELDS[key])) fail('Enter a valid page design');
  const design = {};
  for (const [key, [max, required]] of Object.entries(DESIGN_FIELDS)) {
    const value = raw[key] === undefined ? '' : raw[key];
    if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) fail(`Enter a valid page design ${key}`);
    design[key] = value.trim();
  }
  if (!contactLink(design.contactHref)) fail('Use an HTTPS, email (mailto:) or telephone (tel:) contact link');
  return design;
}
// How a customer buys the package (merasoftware/src/docs/package.md, decision 7). Optional as a whole:
// a package saved before these settings keeps its quote key and works as before until the admin
// chooses them. They change what is sold, so unlike pages and design they are part of the quote key.
const PACKAGE_BILLING = ['one_time', 'monthly'];
const PACKAGE_PAYMENT_OPTIONS = ['full', 'installments_2', 'installments_3'];
const INSTALLMENT_COUNT = { installments_2: 2, installments_3: 3 };
// Monthly packages (src/docs/monthlypackage.md) run as plans: priced by the plan engine's rules
// (servicePlanPricing.js) and sold as a plan order (packagePlanOrder.js). One fixed monthly price (no per
// file); billing cycles with a discount each; 1–12 months. With portal uploads the client gets
// `uploadsPerMonth` updates a month (null = unlimited); without, the team posts work updates.
// monthlyPlanShape is the one package → plan mapping; the quote, the order and the uploads all read it.
function monthlyPlanShape(item, unitPrice) {
  const monthly = item.monthly;
  const uploads = item.portalUploads === true;
  const count = uploads && Number.isInteger(monthly.uploadsPerMonth) ? monthly.uploadsPerMonth : null;
  const servicePlan = {
    pricingMode: 'fixed', purchaseType: 'recurring', monthlyReferencePrice: unitPrice,
    billingOptions: monthly.billingOptions, maxTenureMonths: monthly.maxTenureMonths,
    paymentDueDays: parsePaymentDueDays(item.paymentDueDays),
    capability: uploads ? 'upload_data' : 'send_reminders', serviceBehavior: uploads ? 'portal_access_control' : 'reminder_only',
    dependency: 'standalone_only', timing: 'during',
    ...(uploads ? { filesLimit: MAX_PROJECT_FILES_PER_UPLOAD, limitScope: count ? 'per_month' : 'unlimited', portalAccessCount: count || undefined,
      releaseMode: count ? 'monthly' : 'all_at_once' } : {}),
  };
  return { _id: null, serviceName: item.name, sellingPrice: 0, servicePlan };
}
const MAX_UPLOADS_PER_MONTH = 31;
const GRACE_UPLOAD_RULES = ['same', 'limited', 'blocked'];
const PAYMENT_RULE_MODES = ['current', 'advance', 'limited_uploads', 'pay_later'];
const INACTIVITY_CONDITIONS = ['upload_pending', 'incomplete'];

function validatePaymentRule(raw, billing) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('Invalid payment rule');
  const mode = raw.mode || 'current';
  if (!PAYMENT_RULE_MODES.includes(mode)) fail('Choose a valid payment rule');
  if (mode === 'current') return { mode: 'current' };
  const dueDays = Number(raw.dueDays ?? 7);
  if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365) fail('Payment due days must be between 0 and 365');
  if (mode === 'limited_uploads') {
    const uploadAllowance = Number(raw.uploadAllowance);
    if (!Number.isInteger(uploadAllowance) || uploadAllowance < 1 || uploadAllowance > 10000) fail('Uploads allowed before payment must be between 1 and 10000');
    return { mode, uploadAllowance, dueDays };
  }
  if (mode === 'pay_later') return { mode, dueDays };
  const advanceType = raw.advanceType === 'percentage' ? 'percentage' : 'fixed';
  const advanceValue = Number(raw.advanceValue);
  if (!Number.isFinite(advanceValue) || advanceValue <= 0 || Math.abs(advanceValue * 100 - Math.round(advanceValue * 100)) > 0.00001
    || (advanceType === 'percentage' && advanceValue > 100)) {
    fail(advanceType === 'percentage' ? 'Enter a valid advance percentage from 0.01 to 100' : 'Enter a valid minimum advance above ₹0');
  }
  const balanceDueBasis = billing !== 'monthly' && raw.balanceDueBasis === 'progress' ? 'progress' : 'days';
  let balanceDueProgress;
  if (balanceDueBasis === 'progress') {
    balanceDueProgress = Number(raw.balanceDueProgress);
    if (!Number.isInteger(balanceDueProgress) || balanceDueProgress < 1 || balanceDueProgress > 100) fail('Due at progress % must be a whole number between 1 and 100');
  }
  const overdueDeactivateDays = billing !== 'monthly' && raw.overdueDeactivateDays !== undefined && raw.overdueDeactivateDays !== null && raw.overdueDeactivateDays !== ''
    ? Number(raw.overdueDeactivateDays)
    : 0;
  if (!Number.isInteger(overdueDeactivateDays) || overdueDeactivateDays < 0 || overdueDeactivateDays > 365) {
    fail('Overdue auto-deactivate days must be between 0 and 365');
  }
  return {
    mode, advanceType, advanceValue, balanceDueBasis,
    ...(balanceDueProgress !== undefined ? { balanceDueProgress } : {}),
    dueDays,
    ...(overdueDeactivateDays > 0 ? { overdueDeactivateDays } : {}),
  };
}

function validateMonthly(raw, portalUploads, unitPrice) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('Choose the monthly settings');
  // Price per file is not sold as a package (owner decision 11 Nov 2026); plans keep it.
  if (raw.pricing !== undefined && raw.pricing !== 'fixed') fail('A monthly package has one fixed monthly price');
  const options = raw.billingOptions;
  if (!Array.isArray(options) || !options.length || options.length > 4) fail('Choose at least one billing cycle');
  const whole = value => (Number.isInteger(value) ? value : fail('Use whole numbers for the monthly settings'));
  const uploads = raw.uploadsPerMonth === undefined || raw.uploadsPerMonth === null ? null : whole(raw.uploadsPerMonth);
  if (uploads !== null && (!portalUploads || uploads < 1 || uploads > MAX_UPLOADS_PER_MONTH)) {
    fail(portalUploads ? `Updates a month are from 1 to ${MAX_UPLOADS_PER_MONTH}, or unlimited` : 'Updates a month belong to a package with portal uploads');
  }
  const graceUploadRule = raw.graceUploadRule === undefined ? 'same' : raw.graceUploadRule;
  if (!GRACE_UPLOAD_RULES.includes(graceUploadRule)) fail('Choose a valid grace period upload rule');
  const graceUploadLimit = graceUploadRule === 'limited' ? whole(raw.graceUploadLimit) : undefined;
  if (graceUploadRule === 'limited' && (graceUploadLimit < 1 || graceUploadLimit > 100)) fail('Grace period upload limit must be between 1 and 100');
  const preDueReminderDays = raw.preDueReminderDays === undefined || raw.preDueReminderDays === null ? 5 : whole(raw.preDueReminderDays);
  if (preDueReminderDays < 0 || preDueReminderDays > 30) fail('Pre-due reminder days must be between 0 and 30');
  const graceReminderDays = raw.graceReminderDays === undefined || raw.graceReminderDays === null ? 1 : whole(raw.graceReminderDays);
  if (graceReminderDays < 0 || graceReminderDays > 365) fail('Grace reminder days must be between 0 and 365');
  const graceEndAction = raw.graceEndAction === 'keep_active' ? 'keep_active' : 'pause_and_expire';
  const monthly = {
    billingOptions: options.map(option => ({ billingCycle: option?.billingCycle, discountPercent: Number(option?.discountPercent || 0) })),
    maxTenureMonths: whole(raw.maxTenureMonths),
    uploadsPerMonth: uploads,
    graceUploadRule,
    ...(graceUploadLimit !== undefined ? { graceUploadLimit } : {}),
    preDueReminderDays,
    graceReminderDays,
    graceEndAction,
  };
  // The plan's own config rules: unique cycles, discount 0–99, length 1–12.
  require('./servicePlanPricing').assertPricingConfig(monthlyPlanShape({ name: 'package', portalUploads, monthly }, unitPrice));
  return monthly;
}
function validatePurchase(raw) {
  const given = ['billing', 'portalUploads', 'paymentOptions', 'monthly'].filter(key => raw[key] !== undefined && raw[key] !== null);
  if (!given.length) return null;
  if (raw.billing === 'monthly') {
    if (typeof raw.portalUploads !== 'boolean') fail('Choose whether this package includes portal uploads');
    if (raw.paymentOptions !== undefined && raw.paymentOptions !== null) fail('A monthly package is paid per billing cycle, without payment options');
    if (Number(raw.offerExtraPrice || 0) !== 0) fail('A monthly package has no offer extras price');
    return { billing: 'monthly', portalUploads: raw.portalUploads, monthly: validateMonthly(raw.monthly, raw.portalUploads, raw.discountedPrice) };
  }
  if (raw.monthly !== undefined && raw.monthly !== null) fail('Monthly settings belong to a monthly package');
  if (given.length !== 3) fail('Choose the billing, portal uploads and payment options together');
  if (!PACKAGE_BILLING.includes(raw.billing)) fail('Choose how this package is billed');
  if (typeof raw.portalUploads !== 'boolean') fail('Choose whether this package includes portal uploads');
  const options = raw.paymentOptions;
  if (!Array.isArray(options) || !options.length || options.some(option => !PACKAGE_PAYMENT_OPTIONS.includes(option)) || new Set(options).size !== options.length) fail('Choose at least one payment option');
  return { billing: raw.billing, portalUploads: raw.portalUploads, paymentOptions: PACKAGE_PAYMENT_OPTIONS.filter(option => options.includes(option)) };
}
// A new package's permanent ID comes from its name (owner decision 7 Nov 2026): "Business Starter" →
// business-starter, then business-starter-2 while taken. Names without Latin letters get "package".
function packageIdBase(name) {
  const base = String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70).replace(/-+$/, '');
  return base && safeId(base) ? base : 'package';
}
const packageIdCandidate = (base, taken) => {
  for (let n = 1; ; n++) { const id = n === 1 ? base : `${base}-${n}`; if (!taken.has(id)) return id; }
};
function validatePackage(raw) {
  if (!raw || !safeId(raw.id)) fail('Use a safe lowercase package ID');
  if (typeof raw.category !== 'string' || !KEY_PATTERN.test(raw.category)) fail('Choose a project category');
  if (!['draft', 'published', 'archived'].includes(raw.status)) fail('Choose a package status');
  const amount = (value, label) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10000000 || Math.abs(money(value) - value) > 0.000001) fail(`Enter a valid ${label} with at most two decimal places`);
    return value;
  };
  const lines = (value, max, required) => {
    if (!Array.isArray(value) || value.length > max || (required && !value.length)) fail('Enter the included work and terms as lists');
    return value.map(line => cleanText(line, 1500, 'scope or term'));
  };
  if (raw.offerSlug && !safeId(raw.offerSlug)) fail('Choose a valid offer');
  if (!Number.isInteger(raw.order) || raw.order < 0 || raw.order > 9999) fail('Enter a valid display order');
  // Website pages this package is shown on. Packages saved before pages existed have none.
  const pages = raw.pages ?? [];
  if (!Array.isArray(pages) || pages.length > 30 || pages.some(slug => !safeId(slug))) fail('Choose valid website pages');
  if (!Array.isArray(raw.linkedPlanIds) || raw.linkedPlanIds.length > 30 || raw.linkedPlanIds.some(id => typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id))) fail('Choose valid service references');
  const regularPrice = amount(raw.regularPrice, 'main price');
  const discountedPrice = amount(raw.discountedPrice, 'discounted price');
  if (discountedPrice > regularPrice) fail('Discounted price cannot be more than the main price');
  const design = validateDesign(raw.design);
  const purchase = validatePurchase(raw);
  const billing = purchase?.billing || raw.billing;
  const isMonthly = billing === 'monthly';
  const paymentDueDays = isMonthly ? parsePaymentDueDays(raw.paymentDueDays) : 0;
  const paymentRule = validatePaymentRule(raw.paymentRule, billing);
  if (!isMonthly && paymentRule?.mode === 'advance' && paymentRule.advanceType === 'fixed' && discountedPrice > 0 && paymentRule.advanceValue > discountedPrice) {
    fail('Minimum advance cannot exceed the discounted package price');
  }
  const inactivityDeactivateDays = !isMonthly && raw.inactivityDeactivateDays !== undefined && raw.inactivityDeactivateDays !== null && raw.inactivityDeactivateDays !== ''
    ? parsePaymentDueDays(raw.inactivityDeactivateDays, { label: 'Inactivity deactivation days' })
    : 0;
  const inactivityCondition = !isMonthly && inactivityDeactivateDays > 0
    ? (INACTIVITY_CONDITIONS.includes(raw.inactivityCondition) ? raw.inactivityCondition : 'incomplete')
    : undefined;
  const inactivityCountdownDays = !isMonthly && inactivityDeactivateDays > 0
    ? (raw.inactivityCountdownDays !== undefined && raw.inactivityCountdownDays !== null && raw.inactivityCountdownDays !== ''
      ? parsePaymentDueDays(raw.inactivityCountdownDays, { label: 'Inactivity countdown days' })
      : 3)
    : 0;
  return {
    id: raw.id, name: cleanText(raw.name, 120, 'package name'), description: cleanText(raw.description, 3000, 'description'),
    category: raw.category, status: raw.status, regularPrice, discountedPrice,
    offerExtraPrice: amount(raw.offerExtraPrice, 'offer extras price'), offerSlug: raw.offerSlug || '',
    inclusions: lines(raw.inclusions, 50, true), terms: lines(raw.terms, 50, false),
    linkedPlanIds: [...new Set(raw.linkedPlanIds)], order: raw.order, pages: [...new Set(pages)],
    ...(isMonthly && raw.paymentDueDays !== undefined && raw.paymentDueDays !== null && raw.paymentDueDays !== '' ? { paymentDueDays } : {}),
    ...(paymentRule ? { paymentRule } : {}),
    ...(!isMonthly && inactivityDeactivateDays > 0 ? { inactivityDeactivateDays, inactivityCondition, inactivityCountdownDays } : {}),
    ...(raw.includeUniversalTerms === false ? { includeUniversalTerms: false } : {}),
    ...(design ? { design } : {}),
    ...(purchase || {}),
  };
}
// Which packages an offer applies to is stored only on the package (offerSlug), so one package
// carries at most one offer while one offer may serve many packages.
function offerEligible(offer, category, now = Date.now()) {
  return !!offer && offer.status === 'published' && Date.parse(offer.endsAt) > now
    && (!offer.targets || offer.targets.includes('projects'))
    && Array.isArray(offer.applicableCategories) && offer.applicableCategories.includes(category);
}
function calculateBenefit(regularPrice, offer, extra = 0) {
  if (!offer) return { discountAmount: 0, finalPrice: regularPrice };
  let finalPrice;
  if (offer.pricingRule === 'fixed_price') finalPrice = Number(offer.offerPrice) + extra;
  else if (offer.pricingRule === 'fixed_discount') finalPrice = regularPrice - Number(offer.benefitValue);
  else if (offer.pricingRule === 'percentage') finalPrice = regularPrice * (1 - Number(offer.benefitValue) / 100);
  else fail('Configure the selected offer pricing rule before using it');
  if (!Number.isFinite(finalPrice) || finalPrice < 0 || finalPrice > regularPrice) fail('Offer pricing must be between zero and the regular package price');
  finalPrice = money(finalPrice);
  return { discountAmount: money(regularPrice - finalPrice), finalPrice };
}
function quotePackage(item, offers, now = Date.now()) {
  const candidate = offers.find(offer => offer.slug === item.offerSlug);
  const offer = offerEligible(candidate, item.category, now) ? candidate : null;
  const terms = [...new Set([...item.terms, ...(offer?.resolvedTerms || [])])];
  // A live offer is calculated from the main price. Without one the package's discounted price
  // is the price and is quoted as the base, so agreements/invoices never show an "Offer benefit".
  const discountedPrice = item.discountedPrice ?? item.regularPrice;
  const quote = offer
    ? { ...calculateBenefit(item.regularPrice, offer, item.offerExtraPrice), regularPrice: item.regularPrice, offer, terms }
    : { discountAmount: 0, finalPrice: discountedPrice, regularPrice: discountedPrice, offer: null, terms };
  // Where and in what order a package is shown does not change its price or scope, so pages,
  // design, order, paymentDueDays, graceEndAction, inactivity and monthly reminder/grace rules stay out of the version key.
  const { pages, design, order, paymentDueDays, graceEndAction, inactivityDeactivateDays, inactivityCondition, monthly: rawMonthly, ...priced } = item;
  if (rawMonthly) {
    const { graceUploadRule, graceUploadLimit, preDueReminderDays, graceReminderDays, ...pricedMonthly } = rawMonthly;
    priced.monthly = pricedMonthly;
  }
  // An offer's own quoteKey (website src/lib/offer-quote.ts) already signs everything commercial
  // about it and leaves out display/timing settings such as its reserve window, so the package
  // version follows that key, as service-plan quotes do (serviceOfferPolicy.js). An offer
  // without a key falls back to its full content.
  const signed = quote.offer?.quoteKey ? { ...quote, offer: quote.offer.quoteKey } : quote;
  const quoteKey = createHash('sha256').update(JSON.stringify({ item: priced, quote: signed })).digest('hex');
  return { ...item, quote, quoteKey };
}
// A monthly choice priced by the plan engine (servicePlanPricing.js quoteServicePlan) at one unit
// price: the package's monthly price, with or without the offer. `planQuote` is the engine's own
// answer, which the plan order is built from (packagePlanOrder.js).
function monthlyQuote(item, unitPrice, choice = {}) {
  const { quoteServicePlan } = require('./servicePlanPricing');
  const quote = quoteServicePlan(monthlyPlanShape(item, unitPrice), { purchase: choice.billingCycle, tenureMonths: choice.tenureMonths });
  return { billingCycle: quote.purchase, cycleMonths: quote.cycleMonths, tenureMonths: quote.tenureMonths, totalCycles: quote.totalCycles,
    uploadsPerMonth: item.portalUploads ? (item.monthly.uploadsPerMonth ?? null) : null,
    perMonthPrice: quote.perMonthPrice, discountPercent: quote.discountPercent, cyclePrice: quote.cyclePrice, totalPrice: quote.totalPrice,
    planQuote: quote };
}
// The one price of a customer's choice (package.md §3): the customize page, the package request and the
// project creation all ask this. One-time: a payment option and its installments (projectInstallments.js);
// monthly: the cycle and length. `quoted` is quotePackage's answer, or a
// reservation's frozen-offer quote (projectPricing.js).
function quoteChoice(item, quoted, choice = {}) {
  if (!item.billing) fail('This package cannot be customized yet', 404);
  const offer = quoted.quote.offer ? { slug: quoted.quote.offer.slug, title: quoted.quote.offer.title, endsAt: quoted.quote.offer.endsAt } : null;
  const base = { packageId: item.id, quoteKey: quoted.quoteKey, billing: item.billing, offer };
  if (item.billing === 'monthly') {
    const charged = monthlyQuote(item, quoted.quote.finalPrice, choice);
    const regular = monthlyQuote(item, quoted.quote.regularPrice, choice);
    const { minimumAdvanceAmount, minimumAdvanceRule } = require('./offerPaymentPolicy');
    const advanceSource = item.paymentRule?.mode === 'advance' ? item.paymentRule : null;
    const minAdv = advanceSource ? minimumAdvanceAmount(advanceSource, charged.cyclePrice) : null;
    let advance = null;
    if (minAdv != null) {
      const rule = minimumAdvanceRule(advanceSource);
      const rawAdvance = Number(choice.advanceAmount ?? minAdv);
      const selected = money(rawAdvance);
      if (!Number.isFinite(rawAdvance) || Math.abs(rawAdvance * 100 - Math.round(rawAdvance * 100)) > 0.00001
        || selected < minAdv || selected > charged.cyclePrice) fail(`Choose an advance from ₹${minAdv} up to ₹${charged.cyclePrice}`);
      advance = { minimum: minAdv, selected, type: rule.type, value: rule.value };
    }
    return { ...base, monthly: charged, regularPrice: regular.totalPrice, discountAmount: money(regular.totalPrice - charged.totalPrice),
      finalPrice: charged.totalPrice, dueNow: advance ? advance.selected : charged.cyclePrice, unitPrice: quoted.quote.finalPrice, regularUnitPrice: quoted.quote.regularPrice,
      ...(advance ? { advance } : {}) };
  }
  const option = choice.paymentOption;
  if (!item.paymentOptions.includes(option)) fail('Choose a way to pay that this package offers');
  const finalPrice = quoted.quote.finalPrice;
  const { minimumAdvanceAmount, minimumAdvanceRule } = require('./offerPaymentPolicy');
  const advanceSource = item.paymentRule && item.paymentRule.mode !== 'current' ? item.paymentRule : quoted.quote.offer;
  const minimumAdvance = minimumAdvanceAmount(advanceSource, finalPrice);
  const advanceRule = minimumAdvance != null ? minimumAdvanceRule(advanceSource) : null;
  let advance = null;
  let installments;
  if (minimumAdvance != null) {
    const rawAdvance = Number(choice.advanceAmount ?? minimumAdvance);
    const selected = money(rawAdvance);
    if (!Number.isFinite(rawAdvance) || Math.abs(rawAdvance * 100 - Math.round(rawAdvance * 100)) > 0.00001
      || selected < minimumAdvance || selected > finalPrice) fail(`Choose an advance from ₹${minimumAdvance} up to ₹${finalPrice}`);
    const count = option === 'installments_3' ? 3 : 2;
    const { resolveAdvanceSecondThreshold } = require('./projectInstallments');
    const secondThreshold = resolveAdvanceSecondThreshold(item.paymentRule);
    installments = buildAdvanceInstallments(finalPrice, count, selected, { secondThreshold });
    const packageAdvance = item.paymentRule?.mode === 'advance';
    const balanceDueBasis = packageAdvance
      ? (item.paymentRule.balanceDueBasis === 'progress' ? 'progress' : 'days')
      : 'progress';
    const dueDays = packageAdvance && balanceDueBasis === 'days' ? Number(item.paymentRule.dueDays ?? 0) : undefined;
    const balanceDueProgress = packageAdvance && balanceDueBasis === 'progress' ? Number(item.paymentRule.balanceDueProgress) : undefined;
    advance = {
      minimum: minimumAdvance,
      selected,
      type: advanceRule.type,
      value: advanceRule.value,
      balanceDueBasis,
      ...(dueDays !== undefined ? { dueDays } : {}),
      ...(balanceDueProgress !== undefined ? { balanceDueProgress } : {}),
    };
  } else {
    installments = INSTALLMENT_COUNT[option] ? buildInstallments(finalPrice, INSTALLMENT_COUNT[option]) : [];
  }
  installments = installments.map(({ installmentNumber, percentage, amount, progressThreshold }) => ({ installmentNumber, percentage, amount, progressThreshold }));
  return { ...base, paymentOption: option, installments, regularPrice: quoted.quote.regularPrice, discountAmount: quoted.quote.discountAmount,
    finalPrice, dueNow: installments[0]?.amount ?? finalPrice, ...(advance ? { advance } : {}) };
}
const quotePackageChoice = (item, offers, choice, now = Date.now()) => quoteChoice(item, quotePackage(item, offers, now), choice);
async function catalogueWithQuotes(offers, admin = false) {
  const items = await readPackages();
  return items.filter(item => admin || item.status === 'published').map(item => quotePackage(item, offers));
}
// Packages priced from their category and add-ons (owner decision 10 Nov 2026). The main price is the
// category's base price plus the chosen add-ons, the same parts a custom project is built from
// (featureCatalogue.js is the one rule). It is frozen in `pricing` when the package is saved: a later
// change of the category or of an add-on never reaches a saved package. The client sends only which
// add-ons and how many; every price is read here, never taken from the request.
const MAX_PACKAGE_SERVICES = 40;
function parseServiceSelection(raw) {
  if (raw.services === undefined || raw.services === null) return undefined;
  if (!Array.isArray(raw.services) || raw.services.length > MAX_PACKAGE_SERVICES) fail(`Choose at most ${MAX_PACKAGE_SERVICES} add-on services`);
  const seen = new Set();
  return raw.services.map(row => {
    if (!row || typeof row.featureId !== 'string' || !/^[a-f\d]{24}$/i.test(row.featureId)) fail('Choose valid add-on services');
    if (seen.has(row.featureId)) fail('An add-on service is chosen twice');
    seen.add(row.featureId);
    const quantity = row.quantity === undefined ? 1 : row.quantity;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) fail('Feature quantity must be a whole number between 1 and 1000');
    return { featureId: row.featureId, quantity };
  });
}
// A saved service keeps the price it was saved with (only its quantity may change). A new one takes the
// current catalogue price. A different category, or an explicit refresh, takes every price afresh.
function parseRepriceServiceIds(raw) {
  if (raw.repriceServiceIds === undefined || raw.repriceServiceIds === null) return [];
  if (!Array.isArray(raw.repriceServiceIds) || raw.repriceServiceIds.length > MAX_PACKAGE_SERVICES) fail(`Choose at most ${MAX_PACKAGE_SERVICES} add-on services`);
  return raw.repriceServiceIds.map(id => {
    if (typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) fail('Choose valid add-on services');
    return id;
  });
}
async function priceFromCatalogue({ category, selection, previous, refresh, refreshServiceIds = [] }) {
  const refreshIds = new Set(refreshServiceIds);
  const reuse = !!previous?.pricing && previous.category === category.category && !refresh;
  let categoryBasePrice;
  if (reuse) categoryBasePrice = previous.pricing.categoryBasePrice;
  else {
    if (category.basePrice === null || category.basePrice === undefined) fail('This category has no base price yet. Set its base price first.');
    categoryBasePrice = category.basePrice;
  }
  // The category's terms follow the same rule as its base price: a saved package keeps the terms it was saved with.
  const categoryTerms = reuse ? [...(previous.pricing.categoryTerms || [])] : [...(category.terms || [])];
  const frozen = new Map(reuse ? previous.pricing.services.filter(row => !refreshIds.has(row.featureId)).map(row => [row.featureId, row]) : []);
  const wanted = selection.filter(row => !frozen.has(row.featureId));
  const docs = wanted.length ? await Product.find({ _id: { $in: wanted.map(row => row.featureId) }, ...sellableFeatureFilter(category.category) }).select('serviceName sellingPrice price isQuantityBased terms').lean() : [];
  const live = new Map(docs.map(doc => [String(doc._id), doc]));
  const services = selection.map(row => {
    // A service saved before add-on terms existed has no `terms` field; it gets none (no backfill, the price stays as saved).
    const kept = frozen.get(row.featureId);
    if (kept) return { featureId: row.featureId, name: kept.name, unitPrice: kept.unitPrice, isQuantityBased: !!kept.isQuantityBased, quantity: kept.isQuantityBased ? row.quantity : 1, terms: [...(kept.terms || [])] };
    const doc = live.get(row.featureId);
    if (!doc) {
      const old = previous?.pricing?.services?.find(service => service.featureId === row.featureId);
      fail(old ? `${old.name} is no longer offered; remove it` : 'An add-on service is unavailable for this category. Refresh the list.');
    }
    const [line] = featureLines([doc], { [row.featureId]: row.quantity });
    return { featureId: row.featureId, name: line.name, unitPrice: line.unitPrice, isQuantityBased: !!doc.isQuantityBased, quantity: line.quantity, terms: line.terms };
  });
  const total = money(categoryBasePrice + services.reduce((sum, row) => sum + money(row.unitPrice * row.quantity), 0));
  return { total, snapshot: { categoryBasePrice, categoryTerms, services } };
}
// The terms a package gets automatically from its category and add-ons (frozen in pricing), in order, without repeats.
const automaticTerms = (pricing) => pricing ? [...new Set([...(pricing.categoryTerms || []), ...pricing.services.flatMap(row => row.terms || [])])] : [];
// The included work shows how many of each quantity add-on the package has: its line ("Reels", or "N × Reels"
// with an older number) becomes "4 × Reels" from the saved quantity. The same line rule as the website form
// (src/lib/package-pricing.ts addOnLine / isAddOnLine). A line written differently is the admin's own and is
// left alone; no line is added. Invoices read `pricing`, not these lines.
const isAddOnLine = (line, name) => {
  const text = line.trim().toLowerCase();
  const target = name.trim().toLowerCase();
  const tail = ` × ${target}`;
  return text === target || (text.endsWith(tail) && /^\d+$/.test(text.slice(0, text.length - tail.length)));
};
const withAddOnNumbers = (inclusions, services) => inclusions.map(line => {
  const service = services.find(row => row.isQuantityBased && isAddOnLine(line, row.name));
  return service ? `${service.quantity} × ${service.name}` : line;
});
async function savePackage(raw, creating, offers, packagePages = []) {
  // A new package without an ID gets one from its name; an ID is never typed or changed by the admin.
  const autoId = creating && (raw?.id === undefined || raw?.id === '');
  const item = validatePackage(autoId ? { ...raw, id: 'package' } : raw);
  if (item.pages.some(slug => !packagePages.some(page => page.slug === slug))) fail('A selected website page no longer exists. Refresh and try again.');
  const existing = await readPackages();
  // A draft's ID is reserved for it (helpers/packageDrafts.js), so an automatic ID skips those too.
  const draftIds = async () => (await Draft.find().select('packageId').lean()).map(row => row.packageId);
  // A deleted package leaves a minimal tombstone behind. It is not catalogue
  // data, only an identity reservation for historical orders and requests.
  const retiredIds = async () => Object.keys((await Catalogue.findById('packages').select('retiredPackageIds').lean())?.retiredPackageIds || {});
  if (autoId) item.id = packageIdCandidate(packageIdBase(item.name), new Set([...existing.map(row => row.id), ...await draftIds(), ...await retiredIds()]));
  if (creating && existing.some(row => row.id === item.id)) fail('This package ID already exists', 409);
  if (creating && (await retiredIds()).includes(item.id)) fail('This package ID was retired and cannot be reused', 409);
  if (!creating && !existing.some(row => row.id === item.id)) fail('Package not found', 404);
  // package.md decision 15: a new package is published only with its purchase settings; once chosen
  // they are never dropped again (older packages simply have none until the admin chooses them).
  if (!item.billing && ((creating && item.status === 'published') || existing.find(row => row.id === item.id)?.billing)) {
    fail('Choose the billing, portal uploads and payment options for this package');
  }
  // An archived category keeps its old packages, but only an archived package may stay in it.
  const category = await getProjectCategory(item.category);
  if (!category || (category.status !== 'active' && item.status !== 'archived')) fail('Choose an active project category');
  // A package is priced either from its category and add-ons (above) or by hand (typed main and discount price),
  // and may be switched between the two on edit as well. A monthly package works the same way
  // (owner decision 11 Nov 2026): its category + add-ons price is the price of one month.
  const selection = parseServiceSelection(raw);
  const previous = creating ? undefined : existing.find(row => row.id === item.id);
  if (selection !== undefined) {
    if (!item.billing) fail('Choose how this package is billed before pricing it from its category and add-ons');
    const priced = await priceFromCatalogue({ category, selection, previous, refresh: raw.repriceFromCurrent === true, refreshServiceIds: parseRepriceServiceIds(raw) });
    if (money(item.regularPrice) !== priced.total) fail('The main price changed. Review the current category and add-on prices.', 409);
    // Preserve the admin's order for custom lines and still-valid automatic terms;
    // drop removed automatic terms and append any newly added automatic terms.
    const prevAuto = new Set(automaticTerms(previous?.pricing));
    item.pricing = priced.snapshot;
    const nextAuto = automaticTerms(item.pricing);
    const nextAutoSet = new Set(nextAuto);
    const kept = item.terms.filter(line => !prevAuto.has(line) || nextAutoSet.has(line));
    item.terms = [...new Set([...kept, ...nextAuto])];
    item.inclusions = withAddOnNumbers(item.inclusions, item.pricing.services);
    if (item.terms.length > 50) fail('The package terms are more than 50 lines. Shorten them or remove an add-on.');
  }
  if (item.linkedPlanIds.length) {
    const count = await Product.countDocuments({ _id: { $in: item.linkedPlanIds }, category: 'service_plan', isServicePlan: true, isHidden: false, retiredAt: null, archivedAt: null });
    if (count !== item.linkedPlanIds.length) fail('A referenced service is unavailable. Select active portal services.');
  }
  checkOrCleanOfferLink(item, offers);
  // Dates for the website's "recently added" and "recently modified" sorts (owner decision, 12 Nov 2026). A package
  // saved before these dates existed gets no invented date: createdAt is kept only when it is already stored.
  const now = new Date();
  if (creating) item.createdAt = now;
  else if (previous?.createdAt) item.createdAt = previous.createdAt;
  item.updatedAt = now;
  try {
    await Catalogue.updateOne({ _id: 'packages' }, { $setOnInsert: { packages: {} } }, { upsert: true });
  } catch (error) { if (error.code !== 11000) throw error; }
  // The write only creates when the ID is still free; an automatic ID taken meanwhile moves to the next number.
  for (let attempt = 0; attempt < 20; attempt++) {
    const path = `packages.${item.id}`;
    const result = await Catalogue.updateOne({ _id: 'packages', ...(creating ? { [path]: { $exists: false } } : { [path]: { $exists: true } }) }, { $set: { [path]: item } });
    if (result.matchedCount) return item;
    if (!autoId) break;
    item.id = packageIdCandidate(packageIdBase(item.name), new Set([...(await readPackages()).map(row => row.id), ...await draftIds(), ...await retiredIds()]));
  }
  fail('Package changed; refresh the catalogue and try again', 409);
}

// Permanent deletion removes a future catalogue package in any state. Customer orders, invoices,
// reservations and start requests hold their own immutable snapshots and are
// never read or changed here.
async function deletePackage(id) {
  if (!safeId(id)) fail('Choose a valid package');
  const path = `packages.${id}`;
  let deleted = null;
  await mongoose.connection.transaction(async session => {
    const catalogue = await Catalogue.findOne({ _id: 'packages', [path]: { $exists: true } })
      .select({ [path]: 1 }).session(session).lean();
    if (!catalogue) fail('Package not found', 404);
    deleted = catalogue.packages[id];
    const result = await Catalogue.updateOne(
      { _id: 'packages', [path]: { $exists: true } },
      { $set: { [`retiredPackageIds.${id}`]: { deletedAt: new Date() } }, $unset: { [path]: '' } },
      { session },
    );
    if (result.modifiedCount !== 1) fail('Package changed; refresh the catalogue and try again', 409);
    await Draft.deleteOne({ packageId: id }, { session });
  });
  return { id, name: deleted.name };
}

// The list-level Publish/Archive controls never accept a package object from
// the browser. They re-use the normal save validation with the latest
// catalogue row, so a stale list cannot overwrite a package edit.
async function transitionPackageStatus(id, status, offers, packagePages = []) {
  if (!safeId(id)) fail('Choose a valid package');
  if (!['published', 'archived'].includes(status)) fail('Choose whether to publish or archive the package');
  if (await Draft.exists({ packageId: id })) fail('This package has a draft in progress. Continue or discard the draft first.', 409);
  const current = (await readPackages()).find(item => item.id === id);
  if (!current) fail('Package not found', 404);
  if (current.status === status) return current;
  if (status === 'archived') {
    const running = offers.find(offer => offer.status === 'published' && Date.parse(offer.endsAt) > Date.now()
      && (offer.packageId === id || (!!current.offerSlug && offer.slug === current.offerSlug)));
    if (running) fail(`End the running offer "${running.title}" before archiving this package.`, 409);
    const path = `packages.${id}`;
    const updatedAt = new Date();
    const result = await Catalogue.updateOne({ _id: 'packages', [path]: { $exists: true } }, { $set: { [`${path}.status`]: 'archived', [`${path}.offerSlug`]: '', [`${path}.updatedAt`]: updatedAt } });
    if (result.modifiedCount !== 1) fail('Package changed; refresh the catalogue and try again', 409);
    return { ...current, status: 'archived', offerSlug: '', updatedAt };
  }
  // savePackage owns every sellability check. Restore the editor-only service
  // selection from its frozen snapshot before handing the current row to it.
  const raw = current.pricing ? { ...current, services: current.pricing.services.map(row => ({ featureId: row.featureId, quantity: row.quantity })) } : current;
  return savePackage({ ...raw, status }, false, offers, packagePages);
}
// Inline list priority/display-order update: atomic, does not touch updatedAt
// so "Recently modified" sorting stays meaningful for real package edits.
async function updatePackageOrder(id, order) {
  if (!safeId(id)) fail('Choose a valid package');
  if (!Number.isInteger(order) || order < 0 || order > 9999) fail('Enter a valid display order');
  if (await Draft.exists({ packageId: id })) fail('This package has a draft in progress. Continue or discard the draft first.', 409);
  const current = (await readPackages()).find(item => item.id === id);
  if (!current) fail('Package not found', 404);
  if (current.order === order) return current;
  const path = `packages.${id}`;
  const result = await Catalogue.updateOne({ _id: 'packages', [path]: { $exists: true } }, { $set: { [`${path}.order`]: order } });
  if (result.modifiedCount !== 1) fail('Package changed; refresh the catalogue and try again', 409);
  return { ...current, order };
}
function checkOfferFits(item, offer) {
  if (!offer || !offer.pricingRule || !offer.applicableCategories?.includes(item.category)) fail(`The offer is unavailable or does not match the category of ${item.name}`);
  calculateBenefit(item.regularPrice, offer, item.offerExtraPrice);
}
// Only a currently running offer enforces compatibility on package save. Expired, archived, draft or
// missing offers never block saving/publishing a package: an expired published offer keeps its link
// while it still fits (so admin endedOfferFor still works), otherwise the stale link is cleared.
function checkOrCleanOfferLink(item, offers, now = Date.now()) {
  if (!item.offerSlug || item.status === 'archived') return;
  const offer = offers.find(row => row.slug === item.offerSlug);
  const running = !!offer && offer.status === 'published' && Date.parse(offer.endsAt) > now;
  if (running) { checkOfferFits(item, offer); return; }
  const expiredPublished = !!offer && offer.status === 'published' && Date.parse(offer.endsAt) <= now;
  if (!expiredPublished) { item.offerSlug = ''; return; }
  try { checkOfferFits(item, offer); }
  catch { item.offerSlug = ''; }
}
// The offer editor's package ticks: ticked packages move to this offer (from any other offer),
// unticked packages that were on it lose it. Same package.offerSlug the package editor saves.
async function linkOfferPackages(offerSlug, packageIds, offers) {
  if (!safeId(offerSlug)) fail('Choose a valid offer');
  if (!Array.isArray(packageIds) || packageIds.length > 100 || packageIds.some(id => !safeId(id))) fail('Choose valid packages');
  const offer = offers.find(row => row.slug === offerSlug);
  if (!offer) fail('Save the offer before linking packages');
  if (packageIds.length && !offer.pricingRule) fail('Choose a pricing rule for this offer before linking packages');
  const packages = await readPackages();
  const wanted = new Set(packageIds);
  const changes = {};
  // Only packages whose offer really changes get a new "modified" date.
  const touched = new Set();
  for (const id of wanted) {
    const item = packages.find(row => row.id === id);
    if (!item || item.status === 'archived') fail('A selected package is unavailable. Refresh and try again.');
    checkOfferFits(item, offer);
    if (item.offerSlug !== offerSlug) { changes[`packages.${id}.offerSlug`] = offerSlug; touched.add(id); }
  }
  for (const item of packages) if (item.offerSlug === offerSlug && !wanted.has(item.id)) { changes[`packages.${item.id}.offerSlug`] = ''; touched.add(item.id); }
  if (touched.size) {
    const updatedAt = new Date();
    for (const id of touched) changes[`packages.${id}.updatedAt`] = updatedAt;
  }
  if (Object.keys(changes).length) await Catalogue.updateOne({ _id: 'packages' }, { $set: changes });
  return [...wanted];
}
// A website page is being deleted: remove it from every package. The packages themselves stay.
async function unlinkPackagePage(slug) {
  if (!safeId(slug)) fail('Choose a valid website page');
  const changes = {};
  for (const item of await readPackages()) {
    if (item.pages?.includes(slug)) changes[`packages.${item.id}.pages`] = item.pages.filter(page => page !== slug);
  }
  if (Object.keys(changes).length) await Catalogue.updateOne({ _id: 'packages' }, { $set: changes });
  return Object.keys(changes).length;
}
// Permanently deletes an add-on from the product catalogue AND strips it (price, inclusion line, auto-terms)
// from every saved package that uses it. Validates all affected packages and purchase history before writing.
async function removeAddOnFromPackages(addOnId, offers = []) {
  if (typeof addOnId !== 'string' || !/^[a-f\d]{24}$/i.test(addOnId)) fail('Choose a valid add-on');
  const product = await Product.findOne({ _id: addOnId, category: 'feature_upgrades' }).select('_id serviceName').lean();
  if (!product) fail('Add-on not found', 404);
  const Order = require('../models/orderProductModel');
  const purchaseCount = await Order.countDocuments({ productId: addOnId });
  if (purchaseCount > 0) {
    fail(`This add-on has ${purchaseCount} purchase${purchaseCount === 1 ? '' : 's'} and cannot be deleted. Hide it instead.`);
  }
  const packages = await readPackages();
  const changes = {};
  const updatedPackages = [];
  const now = new Date();
  for (const item of packages) {
    const services = item.pricing?.services;
    if (!Array.isArray(services) || !services.some(row => row.featureId === addOnId)) continue;
    const removed = services.find(row => row.featureId === addOnId);
    const remaining = services.filter(row => row.featureId !== addOnId);
    const newRegularPrice = money(item.pricing.categoryBasePrice + remaining.reduce((sum, row) => sum + money(row.unitPrice * row.quantity), 0));
    if (newRegularPrice <= 0) fail(`Package "${item.name}" would have ₹0 price without "${removed.name}". Edit that package first.`);
    const newDiscountedPrice = Math.min(item.discountedPrice, newRegularPrice);
    const newInclusions = (item.inclusions || []).filter(line => !isAddOnLine(line, removed.name));
    if (!newInclusions.length) fail(`Package "${item.name}" has no other included work besides "${removed.name}". Edit that package first.`);
    const newPricing = { ...item.pricing, services: remaining };
    const typedTerms = (item.terms || []).filter(line => !automaticTerms(item.pricing).includes(line));
    const newTerms = [...new Set([...typedTerms, ...automaticTerms(newPricing)])];
    const nextItem = {
      ...item,
      regularPrice: newRegularPrice,
      discountedPrice: newDiscountedPrice,
      inclusions: newInclusions,
      terms: newTerms,
      pricing: newPricing,
      updatedAt: now,
    };
    checkOrCleanOfferLink(nextItem, offers);
    changes[`packages.${item.id}`] = nextItem;
    updatedPackages.push(item.name);
  }
  if (Object.keys(changes).length) {
    await Catalogue.updateOne({ _id: 'packages' }, { $set: changes });
  }
  await Product.findByIdAndDelete(addOnId);
  return { id: addOnId, updatedPackages };
}
function reservationMatchesPackage(reservation, packageItem) {
  if (!reservation || !packageItem) return false;
  const snap = reservation.offerSnapshot;
  if (snap?.packageId) return snap.packageId === packageItem.id;
  if (Array.isArray(snap?.packageIds) && snap.packageIds.length > 0) return snap.packageIds.includes(packageItem.id);
  return Boolean(packageItem.offerSlug && packageItem.offerSlug === reservation.offerSlug
    && (!snap?.applicableCategories?.length || snap.applicableCategories.includes(packageItem.category)));
}

const ACTIVE_ORDER_FILTER = packageId => ({
  $or: [
    { 'salesPackage.package.id': packageId },
    { 'projectSnapshot.salesAgreement.package.id': packageId },
  ],
  orderVisibility: { $ne: 'cancelled' },
  status: { $nin: ['completed', 'cancelled'] },
  projectDeactivated: { $ne: true },
  servicePlanStatus: { $nin: ['expired', 'cancelled', 'closed'] },
});

function buildSyncablePackageFields(pkg) {
  const monthly = pkg.billing === 'monthly' && pkg.monthly
    ? {
        graceUploadRule: pkg.monthly.graceUploadRule || 'same',
        graceUploadLimit: pkg.monthly.graceUploadLimit ?? null,
        preDueReminderDays: pkg.monthly.preDueReminderDays ?? null,
        graceReminderDays: pkg.monthly.graceReminderDays ?? null,
        graceEndAction: pkg.monthly.graceEndAction === 'keep_active' ? 'keep_active' : 'pause_and_expire',
      }
    : null;
  return {
    name: pkg.name,
    description: pkg.description || '',
    inclusions: Array.isArray(pkg.inclusions) ? [...pkg.inclusions] : [],
    terms: Array.isArray(pkg.terms) ? [...pkg.terms] : [],
    paymentDueDays: parsePaymentDueDays(pkg.paymentDueDays),
    graceEndAction: parseGraceEndAction(pkg.graceEndAction),
    inactivityDeactivateDays: Number(pkg.inactivityDeactivateDays || 0),
    inactivityCondition: pkg.inactivityCondition === 'incomplete' ? 'incomplete' : 'upload_pending',
    inactivityCountdownDays: pkg.inactivityCountdownDays !== undefined && pkg.inactivityCountdownDays !== null
      ? Number(pkg.inactivityCountdownDays)
      : 3,
    ...(pkg.paymentRule?.mode === 'advance' ? { overdueDeactivateDays: Number(pkg.paymentRule.overdueDeactivateDays || 0) } : {}),
    ...(monthly ? { monthly } : {}),
  };
}

function applySyncableFieldsToPackageSnapshot(existingPkg, syncable) {
  if (!existingPkg || typeof existingPkg !== 'object') return existingPkg;
  const next = {
    ...existingPkg,
    name: syncable.name,
    description: syncable.description,
    inclusions: syncable.inclusions,
    terms: syncable.terms,
    paymentDueDays: syncable.paymentDueDays,
    graceEndAction: syncable.graceEndAction,
    inactivityDeactivateDays: syncable.inactivityDeactivateDays,
    inactivityCondition: syncable.inactivityCondition,
    inactivityCountdownDays: syncable.inactivityCountdownDays,
  };
  if (syncable.monthly) {
    next.monthly = { ...(existingPkg.monthly || {}), ...syncable.monthly };
  }
  if (existingPkg.paymentRule?.mode === 'advance' && syncable.overdueDeactivateDays !== undefined) {
    const nextRule = { ...existingPkg.paymentRule };
    if (syncable.overdueDeactivateDays > 0) nextRule.overdueDeactivateDays = syncable.overdueDeactivateDays;
    else delete nextRule.overdueDeactivateDays;
    next.paymentRule = nextRule;
  }
  return next;
}

async function listActiveOrdersForPackage(packageId) {
  if (!packageId || typeof packageId !== 'string') fail('Choose a valid package');
  const pkg = (await readPackages()).find(row => row.id === packageId);
  if (!pkg) fail('Package not found', 404);
  const Order = require('../models/orderProductModel');
  const User = require('../models/userModel');
  const orders = await Order.find(ACTIVE_ORDER_FILTER(packageId))
    .select('userId orderItems status isServicePlan servicePlanStatus servicePlanSnapshot.paymentDueDays salesPackage.package.paymentDueDays projectSnapshot.salesAgreement.package.paymentDueDays createdAt')
    .sort({ createdAt: -1 })
    .lean();
  const userIds = [...new Set(orders.map(o => String(o.userId)).filter(Boolean))];
  const users = userIds.length
    ? await User.find({ _id: { $in: userIds } }).select('name email').lean()
    : [];
  const userMap = new Map(users.map(u => [String(u._id), u]));
  return {
    packageId: pkg.id,
    packageName: pkg.name,
    packageGraceDays: parsePaymentDueDays(pkg.paymentDueDays),
    orders: orders.map(o => {
      const u = userMap.get(String(o.userId));
      const currentGraceDays = Number(
        o.servicePlanSnapshot?.paymentDueDays
        ?? o.salesPackage?.package?.paymentDueDays
        ?? o.projectSnapshot?.salesAgreement?.package?.paymentDueDays
        ?? 0,
      );
      return {
        orderId: String(o._id),
        clientName: u?.name || 'Customer',
        clientEmail: u?.email || '',
        orderTitle: o.orderItems?.[0]?.name || pkg.name,
        status: o.status,
        servicePlanStatus: o.servicePlanStatus || null,
        isMonthly: Boolean(o.isServicePlan),
        currentGraceDays,
        createdAt: o.createdAt,
      };
    }),
  };
}

async function syncPackagePoliciesToOrders(packageId, orderIds = []) {
  if (!packageId || typeof packageId !== 'string') fail('Choose a valid package');
  const pkg = (await readPackages()).find(row => row.id === packageId);
  if (!pkg) fail('Package not found', 404);
  const ids = [...new Set((Array.isArray(orderIds) ? orderIds : []).map(String).filter(Boolean))];
  if (!ids.length) return { packageId: pkg.id, updatedCount: 0, reconciledInvoices: 0 };
  const Order = require('../models/orderProductModel');
  const syncable = buildSyncablePackageFields(pkg);
  const orders = await Order.find({ ...ACTIVE_ORDER_FILTER(packageId), _id: { $in: ids } });
  const updatedIds = [];
  for (const order of orders) {
    if (order.isServicePlan && order.servicePlanSnapshot) {
      order.servicePlanSnapshot.paymentDueDays = syncable.paymentDueDays;
      order.markModified('servicePlanSnapshot');
    }
    if (order.salesPackage?.package) {
      order.salesPackage.package = applySyncableFieldsToPackageSnapshot(order.salesPackage.package, syncable);
      order.markModified('salesPackage');
    }
    if (order.projectSnapshot?.salesAgreement?.package) {
      order.projectSnapshot.salesAgreement.package = applySyncableFieldsToPackageSnapshot(order.projectSnapshot.salesAgreement.package, syncable);
      order.markModified('projectSnapshot');
    }
    await order.save();
    updatedIds.push(String(order._id));
  }
  const { reconcileOrdersAfterPolicySync } = require('./actionRuleWorker');
  const { reconciledInvoices } = updatedIds.length
    ? await reconcileOrdersAfterPolicySync(updatedIds)
    : { reconciledInvoices: 0 };
  return { packageId: pkg.id, updatedCount: updatedIds.length, reconciledInvoices };
}

module.exports = { money, fail, readPackages, reservedPackageIds, monthlyPlanShape, validatePackage, validateDesign, packageIdBase, offerEligible, calculateBenefit, quotePackage, quoteChoice, quotePackageChoice, catalogueWithQuotes, savePackage, deletePackage, transitionPackageStatus, updatePackageOrder, linkOfferPackages, unlinkPackagePage, removeAddOnFromPackages, reservationMatchesPackage, buildSyncablePackageFields, applySyncableFieldsToPackageSnapshot, listActiveOrdersForPackage, syncPackagePoliciesToOrders, INSTALLMENT_COUNT };

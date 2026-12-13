const leadModel = require("../../models/leadModel");
const userModel = require("../../models/userModel");
const uploadProductPermission = require("../../helpers/permission");
const { isAccountEmail } = require("../../helpers/emailValidator");
const {
  CLIENT_DEFAULT_PASSWORD,
  isUpgradeableMember,
  createClientAccount,
  upgradeMemberToClient,
} = require("../../helpers/clientAccount");
const { executeGuestCascadeDelete } = require("../../helpers/guestCascadeDelete");
const { sendClientAccountCreatedEmail } = require("../../helpers/emailService");
const { NO_MARKETING_STATUSES, behaviourFromStatus } = require("../../helpers/leadStatuses");
const { hasConfirmedName } = require("../../helpers/leadName");
const { findAccountsByPhone } = require("../../helpers/leadPhone");
const { inspectLeadClient } = require("../../helpers/leadClientLink");

const convertLeadController = async (req, res) => {
  try {
    // Creating or upgrading a login account: the token's role must be admin AND
    // the account must still be admin in the database (a token lives 365 days,
    // so a demoted admin's token alone is not enough — same rule as addRole).
    if (req.userRole !== "admin" || !(await uploadProductPermission(req.userId))) {
      return res.status(403).json({
        message: "Forbidden",
        error: true,
        success: false,
      });
    }

    const { leadId } = req.params;
    const upgradeExisting = req.body?.upgradeExisting === true;

    const lead = await leadModel.findById(leadId);
    if (!lead) {
      return res.status(404).json({
        message: "Lead not found",
        error: true,
        success: false,
      });
    }

    const clientLink = await inspectLeadClient(lead);
    if (clientLink.status === "active") {
      return res.status(409).json({
        message: "This lead is already converted to a client",
        error: true,
        success: false,
      });
    }
    if (clientLink.status === "trashed") {
      return res.status(409).json({
        message: "This lead's client is currently in Trash. Restore or permanently delete the client from Trash first.",
        error: true,
        success: false,
      });
    }

    // A project request sent from the portal comes from someone who is already a client.
    if (lead.requestedByUserId) {
      return res.status(409).json({
        message: "This request came from an existing client account, so there is nothing to convert. Open the client from the notes instead.",
        error: true,
        success: false,
      });
    }

    if (NO_MARKETING_STATUSES.includes(lead.status)) {
      return res.status(400).json({
        message: `This lead is ${lead.status}. Change its stage before converting.`,
        error: true,
        success: false,
      });
    }

    const cleanPhone = (lead.phone || "").trim();
    const cleanEmail = (lead.email || "").trim().toLowerCase();

    // Checked before anything is created: an account made for a lead that then can't save would be left behind.
    // A name guessed from WhatsApp is not enough for an account: the admin confirms it in Edit Lead first.
    if (!hasConfirmedName(lead)) {
      return res.status(400).json({
        message: lead.nameFromWhatsapp ? "This lead's name came from WhatsApp. Confirm it in Edit Lead before converting." : "This lead has no name. Add a name before converting.",
        error: true,
        success: false,
      });
    }

    if (!cleanPhone) {
      return res.status(400).json({
        message: "This lead has no phone number. Add a phone before converting.",
        error: true,
        success: false,
      });
    }

    if (!cleanEmail) {
      return res.status(400).json({
        message: "This lead has no email. An email is required to create a client account.",
        error: true,
        success: false,
      });
    }

    // The lead's email becomes the client's login email.
    if (!isAccountEmail(cleanEmail)) {
      return res.status(400).json({
        message: "This lead's email is not a valid email address. Correct it before converting.",
        error: true,
        success: false,
      });
    }

    // Existing-user guard (same email cannot become a second account), decided
    // before anything is deleted. Two exceptions:
    // - the lead's own live guest account: a guest shares its lead's email, and
    //   is cascade-deleted below, since userModel.email has a hard unique index;
    // - a blog-only website member: upgraded in place into the client account,
    //   but only after the admin confirms it (upgradeExisting).
    let memberToUpgrade = null;
    const existingUser = await userModel.findOne({ email: cleanEmail });
    if (lead.reservationUserId && (!existingUser || String(existingUser._id) !== String(lead.reservationUserId))) {
      return res.status(409).json({ message: "This lead is linked to a reserving account. Restore that account's email before converting.", error: true, success: false });
    }
    if (lead.reservationUserId && lead.guestUserId) return res.status(409).json({ message: "Review this linked account's guest access before converting.", error: true, success: false });
    if (existingUser) {
      const isOwnGuest =
        lead.guestUserId && String(existingUser._id) === String(lead.guestUserId);

      if (isUpgradeableMember(existingUser)) {
        if (!upgradeExisting) {
          return res.status(409).json({
            message: "This email already has a website account. Confirm to turn that account into the client account.",
            code: "EXISTING_MEMBER",
            error: true,
            success: false,
          });
        }
        memberToUpgrade = existingUser;
      } else if (!isOwnGuest) {
        return res.status(409).json({
          message: "A user with this email already exists. Cannot convert.",
          error: true,
          success: false,
        });
      }
    }

    // One main phone = one person (merasoftware/src/docs/signup.md §3): an account already on this lead's number
    // is this person's account. A website member found by phone is upgraded, like one found by email; any other
    // account on the number is a conflict, never a reason to make a second account. The lead's own guest doesn't count.
    let matchedByPhone = false;
    const phoneOwners = (await findAccountsByPhone(cleanPhone)).filter((user) => !user.isGuest
      && String(user._id) !== String(lead.guestUserId || "") && String(user._id) !== String(existingUser?._id || "")
      && String(user._id) !== String(lead.reservationUserId || ""));
    if (phoneOwners.length) {
      const [owner] = phoneOwners;
      if (phoneOwners.length > 1 || existingUser || lead.reservationUserId || !isUpgradeableMember(owner)) {
        return res.status(409).json({
          message: `This phone number already belongs to another account (${owner.email}). Correct the lead's phone or email before converting.`,
          error: true,
          success: false,
        });
      }
      if (!upgradeExisting) {
        return res.status(409).json({
          message: `This phone number already has a website account (${owner.email}). Confirm to turn that account into the client account.`,
          code: "EXISTING_MEMBER",
          matchedBy: "phone",
          accountEmail: owner.email,
          error: true,
          success: false,
        });
      }
      memberToUpgrade = await userModel.findById(owner._id);
      matchedByPhone = true;
    }

    // The lead's guest account goes away on convert, whether or not its email
    // still matches the lead's (the lead's email may have been edited since).
    if (lead.guestUserId) {
      const guestResult = await executeGuestCascadeDelete(lead.guestUserId);
      if (!guestResult.deleted && guestResult.reason === "active_chess_game") {
        return res.status(409).json({
          message: "This lead's guest account is in a live chess game. Convert again after the game ends.",
          error: true,
          success: false,
        });
      }
      // Deleted, already gone, or no longer a guest: the link is stale either way.
      lead.guestUserId = null;
    }

    let clientUser;
    if (lead.reservationUserId) {
      // Account upgrade and lead conversion share the same commit as reservation ownership.
      clientUser = await require('mongoose').connection.transaction(async session => {
        const current = await leadModel.findById(leadId).session(session);
        const actor = await userModel.findById(req.userId).session(session);
        const account = current && await userModel.findById(current.reservationUserId).session(session);
        if (!actor?.roles?.includes('admin') || actor.isActive === false || actor.deletedAt) throw new Error('Current admin access required');
        if (!current || current.deletedAt || current.convertedToUserId || current.guestUserId
          || !isUpgradeableMember(account) || account.isActive === false || current.email !== account.email
          || current.email !== cleanEmail || current.phone !== lead.phone) throw new Error('Lead or linked account changed. Refresh before converting.');
        const upgraded = await upgradeMemberToClient(account, { phone: cleanPhone, session });
        current.clientBehaviour = behaviourFromStatus(current.status);
        current.convertedToUserId = upgraded._id; current.status = 'Won';
        await current.save({ session });
        return upgraded;
      });
    } else if (matchedByPhone) {
      // A phone-matched upgrade and its lead must commit together, with identity rechecked after confirmation.
      clientUser = await require('mongoose').connection.transaction(async session => {
        const current = await leadModel.findById(leadId).session(session);
        const account = await userModel.findById(memberToUpgrade._id).session(session);
        const actor = await userModel.findById(req.userId).session(session);
        const { phoneKey } = require('../../helpers/leadPhone');
        if (!actor?.roles?.includes('admin') || actor.deletedAt || actor.isActive === false
          || !current || current.deletedAt || current.convertedToUserId || current.reservationUserId
          || !isUpgradeableMember(account) || account.isActive === false
          || phoneKey(account.phone) !== phoneKey(current.phone) || current.phone !== lead.phone || current.email !== lead.email) {
          throw new Error('Lead or matched account changed. Refresh before converting.');
        }
        const own = await leadModel.findOne({ reservationUserId: account._id, _id: { $ne: current._id } }).session(session);
        if (own) throw new Error('This website account already has a lead. Open that lead instead.');
        const upgraded = await upgradeMemberToClient(account, { phone: cleanPhone, session });
        current.clientBehaviour = behaviourFromStatus(current.status);
        current.convertedToUserId = upgraded._id; current.status = 'Won';
        if (current.email !== upgraded.email) current.followUps.push({ note: `Converted into the website account ${upgraded.email} (same phone). Earlier email: ${current.email}`, badge: 'Won', date: new Date(), createdAt: new Date(), createdBy: req.userId });
        current.email = upgraded.email;
        await current.save({ session });
        return upgraded;
      });
    } else {
      clientUser = memberToUpgrade
        ? await upgradeMemberToClient(memberToUpgrade, { phone: cleanPhone })
        : await createClientAccount({ name: lead.name, email: cleanEmail, phone: cleanPhone });
      lead.clientBehaviour = behaviourFromStatus(lead.status);
      lead.convertedToUserId = clientUser._id;
      lead.status = "Won";
      // Found by phone: the account's email is the client's login, so the lead takes it and keeps the old one in a note.
      if (matchedByPhone && clientUser.email !== cleanEmail) {
        lead.followUps.push({ note: `Converted into the website account ${clientUser.email} (same phone). Earlier email: ${lead.email}`, badge: "Won", date: new Date(), createdAt: new Date(), createdBy: req.userId });
        lead.email = clientUser.email;
      }
      await lead.save();
    }

    // "Client account created" mail: prepared for the admin's Send / Don't Send review and
    // dropped if this response fails. It never carries the default password.
    const trailHandlesClientCreated = await require('../../models/communicationActionRuleModel').exists({
      trailId: { $ne: null },
      startMode: { $in: [null, 'event'] },
      $or: [{ action: 'client.account_created' }, { actions: 'client.account_created' }],
      enabled: true,
      control: { $in: ['auto', 'review'] },
    });
    if (!trailHandlesClientCreated) {
      await sendClientAccountCreatedEmail(clientUser);
    }
    await require("../../helpers/actionEvents").clientAccountCreated(clientUser, { leadId: lead._id }).catch(err => console.error('[action client.account_created]', err.message));
    // A final message the lead had running belongs to the lead, not the new client: it ends here.
    await require("../../helpers/finalMessageCycle").reconcileCycle(leadId, { actor: req.userId });

    return res.json({
      message: memberToUpgrade
        ? "Existing website account turned into the client account"
        : "Lead converted to client successfully",
      data: {
        userId: clientUser._id,
        email: clientUser.email,
        defaultPassword: CLIENT_DEFAULT_PASSWORD,
        upgradedExisting: Boolean(memberToUpgrade),
      },
      success: true,
      error: false,
    });
  } catch (error) {
    console.error("Error converting lead:", error);
    return res.status(400).json({
      message: error.message || "Failed to convert lead",
      error: true,
      success: false,
    });
  }
};

module.exports = convertLeadController;

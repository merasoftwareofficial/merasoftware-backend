const bcrypt = require("bcryptjs");
const userModel = require("../models/userModel");
const { STORE_PLAIN_PASSWORD } = require("../config/accessControlConfig");

// Universal default password given to every admin-made client account (lead
// convert, Add Client). The customer is prompted to set their own on first
// login (mustResetPassword flag, honoured by both the portal and the website login).
const CLIENT_DEFAULT_PASSWORD = "1234";

// Same hashing approach as userSignUp; the plaintext copy is gated by the flag.
const applyDefaultPassword = (user) => {
  const salt = bcrypt.genSaltSync(10);
  user.password = bcrypt.hashSync(CLIENT_DEFAULT_PASSWORD, salt);
  user.mustResetPassword = true;
  if (STORE_PLAIN_PASSWORD) {
    user.plainPassword = CLIENT_DEFAULT_PASSWORD;
  }
};

// A blog-only account made by the website's "Create account" (userSignUp gives
// it roles ['member']). Only such an account may be upgraded into a client;
// staff, partners, customers, guests and trashed accounts never are.
const isUpgradeableMember = (user) =>
  Boolean(user) &&
  !user.isGuest &&
  !user.deletedAt &&
  Array.isArray(user.roles) &&
  user.roles.length > 0 &&
  user.roles.every((role) => role === "member");

const createClientAccount = async ({ name, email, phone }) => {
  const user = new userModel({
    name,
    email,
    phone,
    roles: ["customer"],
    walletBalance: 0,
    referredBy: null,
    referrals: [],
  });
  applyDefaultPassword(user);
  return user.save();
};

// Keeps the same account (_id), so the website profile linked to it — blog
// role, posts, comments — stays linked. Sign-up never verifies the email, so
// whoever chose this member's password may not be the client: the password is
// reset to the default, exactly as for a new client account.
const upgradeMemberToClient = async (user, { name, phone, session }) => {
  user.roles = ["customer"];
  const cleanName = String(name || "").trim();
  if (cleanName) {
    user.name = cleanName;
  }
  if (!user.phone && phone) {
    user.phone = phone;
  }
  applyDefaultPassword(user);
  return user.save(session ? { session } : undefined);
};

// A member who pays for a project themselves becomes a client (owner decision 9 Nov 2026). Unlike
// upgradeMemberToClient (an admin converting a lead), the person acts for themselves: they are signed in and
// are paying, so the account keeps its own password and nothing is reset.
// Written with updateOne, not user.save(): inside the purchase transaction an offer's reservation lock
// (offerReservations.js attachProjectReservation) bumps the account's __v after `user` was loaded, and
// a save of the changed roles array would then fail its version check ("No matching document found").
// A phone added just before (packagePurchase.js) is written in the same update.
const promoteMemberToClient = async (user, { session } = {}) => {
  const set = { roles: ["customer"] };
  if (user.isModified("phone")) {
    set.phone = user.phone;
    set.phoneVerified = user.phoneVerified;
  }
  await userModel.updateOne({ _id: user._id }, { $set: set }, session ? { session } : undefined);
  user.set("roles", ["customer"]);
  return user;
};

module.exports = {
  CLIENT_DEFAULT_PASSWORD,
  isUpgradeableMember,
  createClientAccount,
  upgradeMemberToClient,
  promoteMemberToClient,
};

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const leadModel = require("../models/leadModel");
const userModel = require("../models/userModel");
const { readLeadRemarksSummary } = require("../helpers/leadRemarks");
const { clientLeadExtras } = require("../helpers/wonLead");
const getLeadsController = require("../controller/lead/getLeads");
const getAdminUserWorkspace = require("../controller/user/getAdminUserWorkspace");

let db;
let adminUser;

const mockRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    res: {
      status(code) {
        out.statusCode = code;
        return this;
      },
      json(payload) {
        out.body = payload;
        return this;
      },
    },
  };
};

before(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 60000 }] });
  await mongoose.connect(db.getUri(), { dbName: "lead-remarks-summary-test" });
  adminUser = await userModel.create({ name: "Admin", email: "admin-remarks@test.local", roles: ["admin"] });
});

beforeEach(async () => {
  await Promise.all([
    leadModel.deleteMany({}),
    userModel.deleteMany({ _id: { $ne: adminUser._id } }),
  ]);
});

after(async () => {
  await mongoose.disconnect();
  if (db) await db.stop();
});

test("readLeadRemarksSummary counts followUps and whitespace-safe notes/inquiry flags", async () => {
  const [withBoth, onlyNotes, onlyInquiry, blankLead] = await leadModel.create([
    {
      name: "Lead With FollowUps",
      phone: "9876500001",
      notes: "Called morning",
      followUps: [
        { note: "First call", badge: "Contacted", createdBy: adminUser._id },
        { note: "Sent quotation", badge: "Contacted", createdBy: adminUser._id },
      ],
    },
    {
      name: "Lead With Notes Only",
      phone: "9876500002",
      notes: "Interested in e-commerce",
    },
    {
      name: "Lead With Inquiry Only",
      phone: "9876500003",
      notes: "   ",
      inquiry: { message: "Hi, need website pricing" },
    },
    {
      name: "Lead Empty",
      phone: "9876500004",
      notes: "   ",
    },
  ]);

  const map = await readLeadRemarksSummary([withBoth._id, onlyNotes._id, onlyInquiry._id, blankLead._id, "invalid-id"]);

  assert.deepEqual(map.get(String(withBoth._id)), { remarksCount: 2, hasLeadNotes: true, latestRemark: "Sent quotation" });
  assert.deepEqual(map.get(String(onlyNotes._id)), { remarksCount: 0, hasLeadNotes: true, latestRemark: "Interested in e-commerce" });
  assert.deepEqual(map.get(String(onlyInquiry._id)), { remarksCount: 0, hasLeadNotes: true, latestRemark: "Hi, need website pricing" });
  assert.deepEqual(map.get(String(blankLead._id)), { remarksCount: 0, hasLeadNotes: false, latestRemark: "" });
  assert.equal(map.size, 4);
});

test("getLeadsController returns lightweight remarksCount and hasLeadNotes without followUps payload", async () => {
  const created = await leadModel.create({
    name: "Directory Lead",
    phone: "9876500010",
    notes: "Urgent requirement",
    followUps: [{ note: "Spoke on phone", badge: "Contacted", createdBy: adminUser._id }],
  });

  const { res, out } = mockRes();
  await getLeadsController({ userRole: "admin" }, res);

  assert.equal(out.statusCode, 200);
  assert.equal(out.body.success, true);
  assert.equal(out.body.data.length, 1);
  const row = out.body.data[0];
  assert.equal(String(row._id), String(created._id));
  assert.equal(row.remarksCount, 1);
  assert.equal(row.hasLeadNotes, true);
  assert.equal(row.latestRemark, "Spoke on phone");
  assert.equal(row.followUps, undefined);
});

test("clientLeadExtras and getAdminUserWorkspace surface remarks summary from client linked lead", async () => {
  const [clientWithRemarks, clientWithoutRemarks] = await userModel.create([
    { name: "Converted Client", email: "converted@test.local", phone: "9876500020", roles: ["customer"] },
    { name: "Plain Client", email: "plain@test.local", phone: "9876500021", roles: ["customer"] },
  ]);

  const [leadA] = await leadModel.create([
    {
      name: "Converted Client",
      phone: "9876500020",
      convertedToUserId: clientWithRemarks._id,
      status: "Contacted",
      followUps: [
        { note: "Follow-up 1", badge: "Contacted" },
        { note: "Follow-up 2", badge: "Contacted" },
        { note: "Follow-up 3", badge: "Contacted" },
      ],
    },
    {
      name: "Plain Client",
      phone: "9876500021",
      convertedToUserId: clientWithoutRemarks._id,
      status: "Contacted",
    },
  ]);

  const extras = await clientLeadExtras([clientWithRemarks._id, clientWithoutRemarks._id]);
  assert.equal(extras.get(String(clientWithRemarks._id)).leadId, String(leadA._id));
  assert.equal(extras.get(String(clientWithRemarks._id)).remarksCount, 3);
  assert.equal(extras.get(String(clientWithRemarks._id)).hasLeadNotes, false);
  assert.equal(extras.get(String(clientWithRemarks._id)).latestRemark, "Follow-up 3");
  assert.equal(extras.get(String(clientWithoutRemarks._id)).remarksCount, 0);
  assert.equal(extras.get(String(clientWithoutRemarks._id)).hasLeadNotes, false);
  assert.equal(extras.get(String(clientWithoutRemarks._id)).latestRemark, "");

  const { res, out } = mockRes();
  await getAdminUserWorkspace({ userRole: "admin", query: { customerId: String(clientWithRemarks._id) } }, res);

  assert.equal(out.statusCode, 200);
  assert.equal(out.body.success, true);
  assert.equal(String(out.body.data.customer.leadId), String(leadA._id));
  assert.equal(out.body.data.customer.remarksCount, 3);
  assert.equal(out.body.data.customer.hasLeadNotes, false);
  assert.equal(out.body.data.customer.latestRemark, "Follow-up 3");
});

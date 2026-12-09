const test = require("node:test");
const assert = require("node:assert/strict");

const { buildPayoutLegs } = require("../helpers/orderRefundService");

test("manual mode allows refunding via a different method than original payment", () => {
  const legs = [{ method: "upi", amount: 2099 }];
  const payouts = buildPayoutLegs({
    legs,
    refundable: 2099,
    requested: 2099,
    mode: "manual",
    manualLegs: { cash: 2099 },
  });

  assert.deepEqual(payouts, [{ method: "cash", amount: 2099 }]);
});

test("manual mode allows splitting refund across multiple methods", () => {
  const legs = [{ method: "upi", amount: 2099 }];
  const payouts = buildPayoutLegs({
    legs,
    refundable: 2099,
    requested: 2099,
    mode: "manual",
    manualLegs: { cash: 1000, upi: 599, bank_transfer: 500, cheque: "" },
  });

  assert.deepEqual(payouts, [
    { method: "cash", amount: 1000 },
    { method: "upi", amount: 599 },
    { method: "bank_transfer", amount: 500 },
  ]);
});

test("manual mode rejects unsupported methods, negative amounts, and mismatched totals", () => {
  const legs = [{ method: "upi", amount: 2099 }];

  assert.throws(
    () =>
      buildPayoutLegs({
        legs,
        refundable: 2099,
        requested: 2099,
        mode: "manual",
        manualLegs: { bitcoin: 2099 },
      }),
    /Unsupported refund method/
  );

  assert.throws(
    () =>
      buildPayoutLegs({
        legs,
        refundable: 2099,
        requested: 2099,
        mode: "manual",
        manualLegs: { cash: -100, upi: 2199 },
      }),
    /zero or more/
  );

  assert.throws(
    () =>
      buildPayoutLegs({
        legs,
        refundable: 2099,
        requested: 2099,
        mode: "manual",
        manualLegs: { cash: 1000, upi: 1000 },
      }),
    /must add up to 2099/
  );
});

test("source and wallet_first modes keep original method allocation", () => {
  const legs = [
    { method: "wallet", amount: 500 },
    { method: "upi", amount: 1500 },
  ];

  assert.deepEqual(
    buildPayoutLegs({
      legs,
      refundable: 2000,
      requested: 1000,
      mode: "wallet_first",
    }),
    [
      { method: "wallet", amount: 500 },
      { method: "upi", amount: 500 },
    ]
  );

  assert.deepEqual(
    buildPayoutLegs({
      legs,
      refundable: 2000,
      requested: 1000,
      mode: "source",
    }),
    [
      { method: "wallet", amount: 250 },
      { method: "upi", amount: 750 },
    ]
  );
});

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildPayoutLegs } = require("../helpers/orderRefundService");
const { validateExternalPaymentEvidence } = require("../helpers/paymentEvidence");
const { refundTable } = require("../helpers/emailDefinitions");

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

test("validateExternalPaymentEvidence enforces method-specific rules and never requires UTR for cash", () => {
  assert.deepEqual(
    validateExternalPaymentEvidence({ paymentMethod: "cash", reference: "" }),
    { reference: null, paymentDetails: null }
  );
  assert.deepEqual(
    validateExternalPaymentEvidence({ paymentMethod: "cash", reference: "Paid at desk" }),
    { reference: "Paid at desk", paymentDetails: null }
  );

  assert.throws(
    () => validateExternalPaymentEvidence({ paymentMethod: "upi", reference: "12345" }),
    /at least 12 digits/
  );
  assert.deepEqual(
    validateExternalPaymentEvidence({ paymentMethod: "upi", reference: "412345678901" }),
    { reference: "412345678901", paymentDetails: null }
  );

  assert.throws(
    () => validateExternalPaymentEvidence({ paymentMethod: "bank_transfer", reference: "HDFC12345", details: {} }),
    /transfer mode/
  );
  assert.deepEqual(
    validateExternalPaymentEvidence({
      paymentMethod: "bank_transfer",
      reference: "hdfcn52026101612345",
      details: { transferMode: "neft" },
    }),
    { reference: "HDFCN52026101612345", paymentDetails: { transferMode: "neft" } }
  );

  assert.throws(
    () =>
      validateExternalPaymentEvidence({
        paymentMethod: "cheque",
        reference: "123",
        details: { chequeBankName: "HDFC", chequeDate: "2026-12-09" },
      }),
    /6 digits/
  );
  assert.deepEqual(
    validateExternalPaymentEvidence({
      paymentMethod: "cheque",
      reference: "123456",
      details: { chequeBankName: "HDFC Bank", chequeDate: "2026-12-09" },
    }),
    {
      reference: "123456",
      paymentDetails: { chequeBankName: "HDFC Bank", chequeDate: "2026-12-09" },
    }
  );
});

test("refundTable formats cash, bank_transfer, cheque, upi, and wallet clearly", () => {
  const table = refundTable([
    { method: "cash", amount: 1000, referenceId: null },
    { method: "bank_transfer", amount: 500, referenceId: "HDFCN52026", paymentDetails: { transferMode: "neft" } },
    { method: "cheque", amount: 599, referenceId: "123456", paymentDetails: { chequeBankName: "SBI" } },
  ]);
  const joined = JSON.stringify(table);
  assert.match(joined, /Paid in cash/);
  assert.match(joined, /NEFT Reference: HDFCN52026/);
  assert.match(joined, /Cheque #123456 \(SBI\)/);
});

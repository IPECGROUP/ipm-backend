import test from "node:test";
import assert from "node:assert/strict";
import { combinePettyCashBalances } from "./pettyCashBalances.mjs";

test("combines legacy settlements with registered and approved expenses", () => {
  assert.deepEqual(combinePettyCashBalances({ receivedAmount: "1000", registeredAmount: "100", approvedAmount: "60", unregisteredBalance: "900", unsettledBalance: "940" }, { registeredAmount: "300", approvedAmount: "200" }), {
    receivedAmount: "1000", registeredAmount: "400", approvedAmount: "260", unregisteredBalance: "600", unsettledBalance: "740",
  });
});

test("reports actual totals when expenses exceed received funds", () => {
  assert.deepEqual(combinePettyCashBalances({ receivedAmount: "100", registeredAmount: "20", approvedAmount: "20", unregisteredBalance: "80", unsettledBalance: "80" }, { registeredAmount: "120", approvedAmount: "100" }), {
    receivedAmount: "100", registeredAmount: "140", approvedAmount: "120", unregisteredBalance: "0", unsettledBalance: "0",
  });
});

test("handles an older installation without expense records", () => {
  assert.deepEqual(combinePettyCashBalances({ receivedAmount: "100", registeredAmount: "25", approvedAmount: "10", unregisteredBalance: "75", unsettledBalance: "90" }), {
    receivedAmount: "100", registeredAmount: "25", approvedAmount: "10", unregisteredBalance: "75", unsettledBalance: "90",
  });
});

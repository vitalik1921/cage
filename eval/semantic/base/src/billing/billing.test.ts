import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LedgerBilling } from "./billing.ts";

/** @tests Billing */
describe("Billing", () => {
  /** @covers charge-per-send */
  it("two deliveries are two charges", async () => {
    assert.equal(await new LedgerBilling().charge("a1", 2), 2);
  });
});

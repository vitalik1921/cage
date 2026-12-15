import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueueDelivery } from "./delivery.ts";

/** @tests Delivery */
describe("Delivery", () => {
  /** @covers queue-order */
  it("earlier messages go first", async () => {
    assert.deepEqual(await new QueueDelivery(new Map([["k1", ["m1", "m2"]]])).deliver("k1"), ["m1", "m2"]);
  });
});

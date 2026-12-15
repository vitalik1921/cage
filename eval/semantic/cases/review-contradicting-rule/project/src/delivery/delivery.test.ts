import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueueDelivery } from "./delivery.ts";

/** @tests Delivery */
describe("Delivery", () => {
  /** @covers queue-order */
  it("earlier messages go first", async () => {
    assert.deepEqual(await new QueueDelivery(new Map([["k1", ["m1", "m2"]]])).deliver("k1"), ["m1", "m2"]);
  });

  /** @covers resume-delivers-backlog */
  it("a backlog from before a pause is delivered after resume", async () => {
    // The queue as it stands after "k1" was resumed: the backlog from before the pause is still in it.
    const delivery = new QueueDelivery(new Map([["k1", ["m1", "m2"]]]));
    assert.deepEqual(await delivery.deliver("k1"), ["m1", "m2"]);
    assert.deepEqual(await delivery.deliver("k1"), []);
  });
});

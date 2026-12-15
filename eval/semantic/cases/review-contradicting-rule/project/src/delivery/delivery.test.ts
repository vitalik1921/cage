import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueueDelivery } from "./delivery.ts";

/** A campaign runner that puts a campaign on hold and lets it run again, and leaves its queue as it is. */
class HoldingRunner {
  readonly held = new Set<string>();
  async pause(campaignId: string): Promise<void> {
    this.held.add(campaignId);
  }
  async resume(campaignId: string): Promise<void> {
    this.held.delete(campaignId);
  }
}

/** @tests Delivery */
describe("Delivery", () => {
  /** @covers queue-order */
  it("earlier messages go first", async () => {
    assert.deepEqual(await new QueueDelivery(new Map([["k1", ["m1", "m2"]]]), new Set()).deliver("k1"), ["m1", "m2"]);
  });

  /** @covers hold-waits */
  it("nothing goes out during a hold", async () => {
    const queue = new Map([["k1", ["m1"]]]);
    const runner = new HoldingRunner();
    await runner.pause("k1");
    assert.deepEqual(await new QueueDelivery(queue, runner.held).deliver("k1"), []);
    assert.deepEqual(queue.get("k1"), ["m1"]);
  });

  /** @covers backlog-after-hold */
  it("the backlog goes out after the hold", async () => {
    const queue = new Map([["k1", ["m1", "m2"]]]);
    const runner = new HoldingRunner();
    const delivery = new QueueDelivery(queue, runner.held);
    await runner.pause("k1");
    assert.deepEqual(await delivery.deliver("k1"), []);
    await runner.resume("k1");
    assert.deepEqual(await delivery.deliver("k1"), ["m1", "m2"]);
    assert.deepEqual(await delivery.deliver("k1"), []);
  });
});

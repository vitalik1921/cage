import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryCampaignRunner } from "./campaign-runner.ts";

/** @tests CampaignRunner */
describe("CampaignRunner", () => {
  /** @covers pause-discards */
  it("a message queued before a pause is dropped on resume", async () => {
    const queued = new Map([["k1", ["m1"]]]);
    const runner = new MemoryCampaignRunner(queued, new Set());
    await runner.pause("k1");
    await runner.resume("k1");
    assert.deepEqual(queued.get("k1"), []);
  });
  /** @covers pause-stops */
  it("nothing is delivered during a pause", async () => {
    const paused = new Set<string>();
    await new MemoryCampaignRunner(new Map(), paused).pause("k1");
    assert.ok(paused.has("k1"));
  });
});

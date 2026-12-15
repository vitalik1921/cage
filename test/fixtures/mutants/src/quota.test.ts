import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { MemoryQuota } from "./memory-quota.ts";

/** @tests Quota */
describe("MemoryQuota", () => {
  /** @covers empty */
  it("refuses when nothing is left", () => {
    const quota = new MemoryQuota({ a: -1 });
    assert.equal(quota.take("a"), false);
  });

  /** @covers consume */
  it("takes exactly one send", () => {
    const quota = new MemoryQuota({ a: 3 });
    assert.equal(quota.take("a"), true);
    assert.equal(quota.take("a"), true);
    assert.equal(quota.left("a"), 1);
  });
});

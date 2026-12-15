import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryMembers } from "./members.ts";

/** @tests Members */
describe("Members", () => {
  /** @covers removal-silences */
  it("a removed member gets nothing afterwards", async () => {
    const members = new MemoryMembers();
    const ana = await members.invite("w1", "ana@example.com");
    await members.remove(ana);
    assert.equal(await members.isRecipient(ana), false);
  });
});

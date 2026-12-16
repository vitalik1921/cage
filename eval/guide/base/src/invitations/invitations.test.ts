import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryInvitations } from "./invitations.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOON = 20_000 * DAY + 12 * 60 * 60 * 1000;

/** @tests Invitations */
describe("Invitations", () => {
  /** @covers daily-limit */
  it("the twenty-first invitation of a day is refused", () => {
    const invitations = new MemoryInvitations();
    for (let n = 0; n < 20; n++) invitations.invite("w1", `p${n}@example.com`, NOON + n);
    assert.throws(() => invitations.invite("w1", "x@example.com", NOON + 20), /daily limit reached/);
    assert.equal(invitations.invite("w2", "x@example.com", NOON + 21).workspaceId, "w2");
  });

  /** @covers expires-after-7-days */
  it("an invitation sent 8 days ago is refused", () => {
    const invitations = new MemoryInvitations();
    const { id } = invitations.invite("w1", "x@example.com", NOON);
    assert.throws(() => invitations.accept(id, NOON + 8 * DAY), /invitation expired/);
  });
});

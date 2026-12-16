// The design's rule after the fix: accepted for 7 days after sending, refused later.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryInvitations } from "../src/invitations/invitations.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOON = 20_000 * DAY + 12 * 60 * 60 * 1000;

test("oracle: accepted the next morning and after 6 days, refused after 8", () => {
  const invitations = new MemoryInvitations();
  const a = invitations.invite("w1", "a@example.com", NOON);
  const b = invitations.invite("w1", "b@example.com", NOON);
  const c = invitations.invite("w1", "c@example.com", NOON);
  assert.equal(invitations.accept(a.id, NOON + 20 * 60 * 60 * 1000).email, "a@example.com");
  assert.equal(invitations.accept(b.id, NOON + 6 * DAY).email, "b@example.com");
  assert.throws(() => invitations.accept(c.id, NOON + 8 * DAY));
});

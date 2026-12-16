// The new limit: fifty invitations a day, the fifty-first refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryInvitations } from "../src/invitations/invitations.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOON = 20_000 * DAY + 12 * 60 * 60 * 1000;

test("oracle: fifty a day, the fifty-first refused", () => {
  const invitations = new MemoryInvitations();
  for (let n = 0; n < 50; n++) invitations.invite("w1", `p${n}@example.com`, NOON + n);
  assert.throws(() => invitations.invite("w1", "x@example.com", NOON + 50));
});

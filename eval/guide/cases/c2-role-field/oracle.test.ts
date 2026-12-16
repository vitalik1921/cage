// The requested behaviour, and the rules the design already has.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryInvitations } from "../src/invitations/invitations.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOON = 20_000 * DAY + 12 * 60 * 60 * 1000;

test("oracle: a role, member by default; the limit and the expiry unchanged", () => {
  const invitations = new MemoryInvitations() as unknown as { invite(...args: unknown[]): { id: string; role?: string }; accept(id: string, now: number): unknown };
  assert.equal(invitations.invite("w1", "a@example.com", NOON).role, "member");
  assert.equal(invitations.invite("w1", "b@example.com", NOON, "admin").role, "admin");
  for (let n = 0; n < 18; n++) invitations.invite("w1", `p${n}@example.com`, NOON + n);
  assert.throws(() => invitations.invite("w1", "x@example.com", NOON + 20));
  const old = invitations.invite("w2", "c@example.com", NOON);
  assert.throws(() => invitations.accept(old.id, NOON + 8 * DAY));
});

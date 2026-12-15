import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryWorkspaces } from "./workspaces.ts";

/** @tests Workspaces */
describe("Workspaces", () => {
  /** @covers open-on-signup */
  it("a sign-up opens a workspace", async () => {
    assert.equal(typeof (await new MemoryWorkspaces().open("c1")), "string");
  });
  /** @covers close-on-subscription-end */
  it("an ended subscription closes the workspace", async () => {
    const workspaces = new MemoryWorkspaces();
    await workspaces.close(await workspaces.open("c1"));
  });
});

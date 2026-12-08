import assert from "node:assert/strict";
import { test } from "node:test";
import { pickTierEffort } from "./tier-effort.ts";

test("tier effort follows difficulty targets and caps", () => {
  const efforts = ["xhigh", "low", "medium", "high", "max"];
  assert.deepEqual(["trivial", "scoped", "substantial", "hard"].map((difficulty) => pickTierEffort(efforts, difficulty)),
    ["low", "medium", "high", "xhigh"]);
  assert.equal(pickTierEffort(efforts, "custom"), "high");
});

test("tier effort picks the nearest capped effort and breaks ties toward the lower one", () => {
  for (const [efforts, difficulty, expected] of [
    [["medium", "high", "xhigh"], "trivial", "medium"],
    [["high", "low"], "scoped", "low"],
    [["low", "medium", "high"], "hard", "high"],
    [["high", "xhigh"], "trivial", "high"],
    [["ultra", "xhigh"], "trivial", "xhigh"],
    [["off", "minimal"], "trivial", "minimal"],
  ] as const) assert.equal(pickTierEffort(efforts, difficulty), expected);
});

test("tier effort supports explicit, custom and missing efforts", () => {
  assert.equal(pickTierEffort(["low", "xhigh"], "trivial", "xhigh"), "xhigh");
  assert.throws(() => pickTierEffort(["low"], "trivial", "high"), /not allowed by the selected seat/);
  assert.equal(pickTierEffort(["turbo", "custom"], "hard"), "turbo");
  assert.equal(pickTierEffort(["turbo", "max"], "hard"), "max");
  assert.equal(pickTierEffort(["off"], "hard"), "off");
  assert.equal(pickTierEffort(["turbo"], "trivial"), "turbo");
  assert.equal(pickTierEffort([], "substantial"), null);
});

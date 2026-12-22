import assert from "node:assert/strict";
import test from "node:test";
import { average, clamp, isEven } from "../src/math.js";

test("average of three numbers", () => {
  assert.equal(average([2, 4, 6]), 4);
});

test("average of nothing is zero", () => {
  assert.equal(average([]), 0);
});

test("clamp keeps values in range", () => {
  assert.equal(clamp(15, 0, 10), 10);
  assert.equal(clamp(-5, 0, 10), 0);
});

test("isEven", () => {
  assert.equal(isEven(4), true);
  assert.equal(isEven(7), false);
});

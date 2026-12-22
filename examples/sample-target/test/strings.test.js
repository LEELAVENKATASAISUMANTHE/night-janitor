import assert from "node:assert/strict";
import test from "node:test";
import { isBlank, slugify, truncate } from "../src/strings.js";

test("isBlank", () => {
  assert.equal(isBlank("  "), true);
  assert.equal(isBlank(null), true);
  assert.equal(isBlank("x"), false);
});

test("slugify", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
});

test("truncate", () => {
  assert.equal(truncate("abcdef", 3), "abc…");
  assert.equal(truncate("ab", 3), "ab");
});

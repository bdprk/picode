const test = require("node:test");
const assert = require("node:assert");
const { multiply } = require("../src/math.cjs");
test("multiply", () => assert.equal(multiply(3, 4), 12));

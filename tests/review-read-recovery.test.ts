import assert from "node:assert/strict";
import test from "node:test";
import { recoverDiffRead } from "../src/review-read-recovery.js";

for (const [first, wake, expectedSleeps] of [
  [29995, 30200, 0],
  [100, 31000, 1],
]) {
  test("retry cannot start outside the deadline: " + first, async () => {
    let now = 0,
      sleeps = 0,
      attempts = 0;
    const error = {
      status: 503,
      request: { method: "GET" },
      response: { status: 503, headers: { "retry-after": "0" } },
    };
    await assert.rejects(
      recoverDiffRead(
        "fixture",
        () => {},
        async () => {
          attempts++;
          now = first!;
          throw error;
        },
        {
          now: () => now,
          sleep: async () => {
            sleeps++;
            now = wake!;
          },
        },
      ),
      (e) => e === error,
    );
    assert.equal(sleeps, expectedSleeps);
    assert.equal(attempts, 1);
  });
}

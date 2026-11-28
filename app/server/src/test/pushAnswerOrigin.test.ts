import assert from "node:assert/strict";
import { test } from "vitest";
import { pushAnswerOrigins } from "./pushAnswerOrigin.ts";

const stamp = (conn: number, name: string, at: number, status?: number) => ({
  conn,
  name,
  at,
  ...(status === undefined ? {} : { status }),
});

test("pushAnswerOrigins: GitHub's forwarded answers are the fake's, the edge's own refusal is the edge's, and a status no edge answer accounts for is the relay's (D37)", () => {
  const stamps = [
    stamp(1, "accept", 0),
    stamp(1, "upstream-head", 5),
    stamp(1, "answer", 6, 200),
    stamp(2, "accept", 10),
    stamp(2, "upstream-head", 15),
    stamp(2, "answer", 16, 200),
    stamp(3, "accept", 20),
    stamp(3, "cap", 25),
    stamp(3, "answer", 30, 413),
  ];
  assert.deepEqual(pushAnswerOrigins([200, 200, 413], stamps), [
    "fake",
    "fake",
    "edge",
  ]);
  // The 400 instead of the 413: no edge answer had it.
  assert.deepEqual(pushAnswerOrigins([200, 200, 400], stamps), [
    "fake",
    "fake",
    "relay",
  ]);
  // An edge answer is claimed once: a second 413 is not the edge's.
  assert.deepEqual(pushAnswerOrigins([413, 413], stamps), ["edge", "relay"]);
});

test("pushAnswerOrigins: an edge 400 is the edge's, GitHub's 400 the fake's, by whether GitHub's head came first", () => {
  assert.deepEqual(
    pushAnswerOrigins(
      [400, 400],
      [
        stamp(1, "answer", 1, 400),
        stamp(2, "upstream-head", 2),
        stamp(2, "answer", 3, 400),
      ],
    ),
    ["edge", "fake"],
  );
  // GitHub's head after the edge already answered does not make it GitHub's.
  assert.deepEqual(
    pushAnswerOrigins(
      [413],
      [stamp(1, "answer", 1, 413), stamp(1, "upstream-head", 2)],
    ),
    ["edge"],
  );
});

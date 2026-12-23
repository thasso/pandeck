/**
 * The pending card-payload map a harness session joins to its tool results:
 * consumed once per call id, capped oldest-first, cleared whole.
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import { PendingCardPayloads, withoutCardPayload } from "./tool.ts";

test("a pending card payload is taken once, by its own call id", () => {
  const pending = new PendingCardPayloads();
  pending.capture("b")("payload-b");
  pending.capture("a")("payload-a");
  assert.equal(pending.take("a"), "payload-a");
  assert.equal(pending.take("a"), undefined);
  assert.equal(pending.take("b"), "payload-b");
  assert.equal(pending.take("unknown"), undefined);
});

test("past the cap the oldest pending payload goes first; a re-put counts as new", () => {
  const pending = new PendingCardPayloads();
  for (let i = 0; i < 32; i++) pending.capture(`call-${i}`)(`p${i}`);
  // Refreshing call-0 makes call-1 the oldest.
  pending.capture("call-0")("p0-again");
  pending.capture("call-32")("p32");
  assert.equal(pending.take("call-1"), undefined);
  assert.equal(pending.take("call-0"), "p0-again");
  for (let i = 2; i <= 32; i++)
    assert.equal(pending.take(`call-${i}`), `p${i}`);
});

test("clearing drops pending payloads and invalidates outstanding captures", () => {
  const pending = new PendingCardPayloads();
  pending.capture("a")("payload-a");
  const slow = pending.capture("b");
  pending.clear();
  slow("from the old turn");
  assert.equal(pending.take("a"), undefined);
  assert.equal(pending.take("b"), undefined);
  pending.capture("b")("from the new turn");
  assert.equal(pending.take("b"), "from the new turn");
});

test("a result without its card payload keeps every other field", () => {
  const carded = {
    content: [{ type: "text" as const, text: "digest" }],
    details: { rows: 1 },
    terminate: true,
    cardPayload: "{}",
  };
  assert.deepEqual(withoutCardPayload(carded), {
    content: [{ type: "text", text: "digest" }],
    details: { rows: 1 },
    terminate: true,
  });
  const plain = { content: [{ type: "text" as const, text: "x" }] };
  assert.equal(withoutCardPayload(plain), plain);
});

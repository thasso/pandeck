/**
 * Task-1447 M2: the push route's import-free head parser, framing rules and
 * body trackers (`gitPushFraming.ts`). The tracker table here is the one the
 * relay's copy is pinned to in M3: identical end offsets and payload counts
 * for every split of the same bytes.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "vitest";
import {
  bodyTracker,
  MAX_PENDING,
  HEAD_MAX_BYTES,
  HEAD_MAX_LINES,
  parseRequestHead,
  parseResponseHead,
  requestFraming,
  RESPONSE_HEAD_MAX_BYTES,
  responseFraming,
  type Framing,
} from "./gitPushFraming.ts";

const head = (lines: string[]): Buffer =>
  Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");

test("parseRequestHead: a git POST head, the body's first bytes after it", () => {
  const bytes = Buffer.concat([
    head([
      "POST /github-git/o/r.git/git-receive-pack HTTP/1.1",
      "Host: 127.0.0.1:9",
      "Transfer-Encoding:  chunked ",
      "X-Empty:",
    ]),
    Buffer.from("5\r\nhello"),
  ]);
  const parsed = parseRequestHead(bytes);
  assert.equal(parsed.state, "done");
  if (parsed.state !== "done") return;
  assert.equal(parsed.method, "POST");
  assert.equal(parsed.target, "/github-git/o/r.git/git-receive-pack");
  assert.deepEqual(parsed.rawHeaders, [
    "Host",
    "127.0.0.1:9",
    "Transfer-Encoding",
    "chunked",
    "X-Empty",
    "",
  ]);
  assert.equal(bytes.subarray(parsed.end).toString(), "5\r\nhello");
  // Every prefix short of the blank line is partial.
  for (let n = 0; n < parsed.end; n++)
    assert.equal(
      parseRequestHead(bytes.subarray(0, n)).state,
      "partial",
      `${n}`,
    );
});

test("parseRequestHead: bounds close (over), malformed heads are bad", () => {
  const big = head([
    "GET /github-git/o/r/info/refs?service=git-receive-pack HTTP/1.1",
    `X-Pad: ${"a".repeat(17 * 1024)}`,
  ]);
  assert.equal(parseRequestHead(big).state, "over");
  assert.equal(
    parseRequestHead(Buffer.alloc(HEAD_MAX_BYTES, 0x61)).state,
    "over",
  );
  const lines = Array.from(
    { length: HEAD_MAX_LINES + 1 },
    (_, i) => `X-${i}: v`,
  );
  assert.equal(
    parseRequestHead(head(["GET /github-git/x HTTP/1.1", ...lines])).state,
    "over",
  );
  assert.equal(
    parseRequestHead(
      head(["GET /github-git/x HTTP/1.1", ...lines.slice(0, HEAD_MAX_LINES)]),
    ).state,
    "done",
  );
  // An unfinished head past 100 lines is over before its blank line.
  assert.equal(
    parseRequestHead(
      Buffer.from(`GET /x HTTP/1.1\r\n${"X-a: b\r\n".repeat(110)}`),
    ).state,
    "over",
  );
  const bad = [
    ["GET /github-git/x HTTP/1.0"],
    ["GET http://github.com/x HTTP/1.1"],
    ["GET /github-git/x HTTP/1.1", "X-Fold: a", " folded"],
    ["GET /github-git/x HTTP/1.1", "X-Nul: a\0b"],
    ["GET /github-git/x HTTP/1.1", "Bad Name: v"],
    ["GET /github-git/x HTTP/1.1", "NoColon"],
    ["GET  /github-git/x HTTP/1.1"],
  ];
  for (const lines of bad)
    assert.equal(parseRequestHead(head(lines)).state, "bad", lines.join("|"));
  // A bare CR inside a field.
  assert.equal(
    parseRequestHead(Buffer.from("GET /x HTTP/1.1\r\nX: a\rb\r\n\r\n")).state,
    "bad",
  );
});

test("requestFraming: one framing field, exactly chunked, no GET body", () => {
  const f = (method: string, ...pairs: string[]) =>
    requestFraming(method, pairs);
  assert.deepEqual(f("POST", "Transfer-Encoding", "Chunked"), {
    kind: "chunked",
  });
  assert.deepEqual(f("POST", "Content-Length", "12"), {
    kind: "length",
    length: 12,
  });
  assert.deepEqual(f("GET"), { kind: "length", length: 0 });
  assert.deepEqual(f("GET", "Content-Length", "0"), {
    kind: "length",
    length: 0,
  });
  const refused: [string, ...string[]][] = [
    ["POST", "Content-Length", "1", "Content-Length", "1"],
    ["POST", "Content-Length", "1", "Transfer-Encoding", "chunked"],
    ["POST", "Transfer-Encoding", "gzip, chunked"],
    ["POST", "Transfer-Encoding", "chunked", "Transfer-Encoding", "chunked"],
    ["POST", "Content-Length", "-1"],
    ["POST", "Content-Length", "1e3"],
    ["POST", "Content-Length", "1234567890123456"],
    ["GET", "Content-Length", "3"],
    ["GET", "Transfer-Encoding", "chunked"],
  ];
  for (const [method, ...pairs] of refused)
    assert.equal(f(method, ...pairs), undefined, pairs.join(" "));
});

test("parseResponseHead and responseFraming: 1xx, bodiless, chunked, length, close", () => {
  const parsed = parseResponseHead(
    head(["HTTP/1.1 403 Forbidden", "Content-Type: text/plain"]),
  );
  assert.equal(parsed.state, "done");
  if (parsed.state === "done") assert.equal(parsed.status, 403);
  assert.equal(parseResponseHead(head(["HTTP/1.0 200 OK"])).state, "bad");
  assert.equal(parseResponseHead(head(["HTTP/1.1 99 X"])).state, "bad");
  assert.equal(
    parseResponseHead(Buffer.alloc(RESPONSE_HEAD_MAX_BYTES, 0x61)).state,
    "over",
  );
  const rf = (status: number, ...pairs: string[]) =>
    responseFraming(status, pairs);
  assert.deepEqual(rf(204, "Content-Length", "10"), {
    kind: "length",
    length: 0,
  });
  assert.deepEqual(rf(304, "Transfer-Encoding", "chunked"), {
    kind: "length",
    length: 0,
  });
  assert.deepEqual(rf(200, "Transfer-Encoding", "chunked"), {
    kind: "chunked",
  });
  assert.deepEqual(rf(403, "Content-Length", "7", "Content-Length", "7"), {
    kind: "length",
    length: 7,
  });
  assert.deepEqual(rf(403), { kind: "close" });
  assert.deepEqual(rf(403, "Transfer-Encoding", "gzip"), { kind: "close" });
  assert.equal(
    rf(403, "Content-Length", "7", "Content-Length", "8"),
    undefined,
  );
  assert.equal(rf(403, "Content-Length", "x"), undefined);
});

/** A chunked body with these chunk sizes, extensions on some lines. */
function chunked(
  data: Buffer,
  sizes: readonly number[],
  options: { extensions?: boolean; trailer?: string } = {},
): Buffer {
  const parts: Buffer[] = [];
  let at = 0;
  let i = 0;
  while (at < data.length) {
    const size = Math.min(sizes[i % sizes.length]!, data.length - at);
    const ext = options.extensions && i % 3 === 1 ? ` ;name=v;x="y"` : "";
    parts.push(Buffer.from(`${size.toString(16)}${ext}\r\n`));
    parts.push(data.subarray(at, at + size), Buffer.from("\r\n"));
    at += size;
    i++;
  }
  parts.push(Buffer.from(`0\r\n${options.trailer ?? ""}\r\n`));
  return Buffer.concat(parts);
}

/** Feeds `bytes` in the given pieces: the end offset in `bytes`, or -1. */
function track(
  framing: Framing,
  bytes: Buffer,
  cuts: readonly number[],
  trailers = false,
) {
  const tracker = bodyTracker(framing, { trailers });
  let offset = 0;
  let end = -1;
  const points = [...cuts, bytes.length];
  for (const cut of points) {
    if (cut <= offset) continue;
    const at = tracker.feed(bytes.subarray(offset, cut));
    if (at >= 0 && end < 0) end = offset + at;
    offset = cut;
  }
  return {
    end,
    payload: tracker.payload,
    done: tracker.done,
    error: tracker.error,
  };
}

test("trackers: irregular chunks, extensions and split size lines end at the same offset for every split", () => {
  const data = randomBytes(70_000);
  const body = chunked(data, [1, 4095, 13, 65_536, 2, 777], {
    extensions: true,
  });
  const tail = Buffer.from("GET /next HTTP/1.1\r\n\r\n");
  const bytes = Buffer.concat([body, tail]);
  const whole = track({ kind: "chunked" }, bytes, []);
  assert.deepEqual(whole, {
    end: body.length,
    payload: data.length,
    done: true,
    error: undefined,
  });
  // Byte by byte through the first 300 bytes (inside size lines and data),
  // then random cuts: the same end and payload.
  const byByte = track(
    { kind: "chunked" },
    bytes,
    Array.from({ length: 300 }, (_, i) => i + 1),
  );
  assert.deepEqual(byByte, whole);
  for (let run = 0; run < 20; run++) {
    const cuts = Array.from({ length: 40 }, () =>
      Math.floor(Math.random() * bytes.length),
    ).sort((a, b) => a - b);
    assert.deepEqual(track({ kind: "chunked" }, bytes, cuts), whole);
  }
  // A cut on every byte of the last-chunk and its CRLFs.
  const last = body.length - 5;
  assert.deepEqual(
    track({ kind: "chunked" }, bytes, [
      last,
      last + 1,
      last + 2,
      last + 3,
      last + 4,
    ]),
    whole,
  );
  const length = track({ kind: "length", length: 1000 }, bytes, [1, 999]);
  assert.deepEqual(length, {
    end: 1000,
    payload: 1000,
    done: true,
    error: undefined,
  });
  assert.equal(
    bodyTracker({ kind: "length", length: 0 }, { trailers: false }).done,
    true,
  );
  const close = track({ kind: "close" }, bytes, [5]);
  assert.deepEqual(close, {
    end: -1,
    payload: bytes.length,
    done: false,
    error: undefined,
  });
});

test("trackers: trailers, oversize size lines and broken framing are errors", () => {
  const data = randomBytes(10);
  const trailer = chunked(data, [10], { trailer: "X-T: 1\r\n" });
  assert.equal(track({ kind: "chunked" }, trailer, []).error, "trailer");
  // A response's trailer section passes, its end after the blank line.
  assert.deepEqual(track({ kind: "chunked" }, trailer, [], true), {
    end: trailer.length,
    payload: 10,
    done: true,
    error: undefined,
  });
  const ext = Buffer.from(`a;${"x".repeat(4100)}\r\n`);
  assert.equal(track({ kind: "chunked" }, ext, []).error, "size-line");
  assert.equal(
    track({ kind: "chunked" }, Buffer.from(`${"0".repeat(16)}a\r\n`), []).error,
    "size-line",
  );
  assert.equal(
    track({ kind: "chunked" }, Buffer.from(`${"0".repeat(15)}a\r\n`), []).error,
    undefined,
  );
  assert.equal(
    track({ kind: "chunked" }, Buffer.from("3\r\nabcX\r\n"), []).error,
    "framing",
  );
  assert.equal(
    track({ kind: "chunked" }, Buffer.from("zz\r\n"), []).error,
    "size-line",
  );
  assert.equal(
    track({ kind: "chunked" }, Buffer.from("3\nabc"), []).error,
    "framing",
  );
});

test("trackers: `pending` covers exactly the unvalidated framing at every split, never DATA, at most MAX_PENDING (D12)", () => {
  // Fed byte by byte: the pending count after each byte.
  const pendingAfter = (body: string): number[] => {
    const tracker = bodyTracker({ kind: "chunked" }, { trailers: false });
    return [...Buffer.from(body, "latin1")].map((byte) => {
      tracker.feed(Buffer.from([byte]));
      return tracker.pending;
    });
  };
  // "3\r\n" held until its LF; DATA never; the CR after data held until its
  // LF; the last-chunk held until the empty line ends the message.
  assert.deepEqual(
    pendingAfter("3\r\nabc\r\n0\r\n\r\n"),
    [1, 2, 0, 0, 0, 0, 1, 0, 1, 2, 3, 4, 0],
  );
  // An extension on the last-chunk is part of the held unit.
  assert.deepEqual(pendingAfter("0;e\r\n\r\n"), [1, 2, 3, 4, 5, 6, 0]);
  // Lengths and close-delimited bodies hold nothing.
  for (const framing of [
    { kind: "length", length: 5 },
    { kind: "close" },
  ] as const) {
    const tracker = bodyTracker(framing, { trailers: false });
    tracker.feed(Buffer.from("abc"));
    assert.equal(tracker.pending, 0);
  }
  // The largest a request can hold: the longest last-chunk line and a
  // trailer line one byte short of failing.
  const tracker = bodyTracker({ kind: "chunked" }, { trailers: false });
  tracker.feed(Buffer.from(`0;${"x".repeat(4093)}\r\n${"t".repeat(4096)}`));
  assert.equal(tracker.error, undefined);
  assert.equal(tracker.pending, MAX_PENDING);
  tracker.feed(Buffer.from("t"));
  assert.equal(tracker.error, "size-line");
});

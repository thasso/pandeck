/**
 * Task-1447 M3 (plan v05 F13): the relay's copies of the edge's git push
 * rules stay the edge's. The framing module is pinned line for line below
 * its header comment, and both copies run through the same tables: request
 * and response heads, request framing, and the body trackers' end offsets,
 * payload counts and pending bytes for chunked and Content-Length bodies cut
 * at every split, irregular chunks, extensions and split size lines
 * included. The shown paths and the ALPN are pinned too.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import {
  GIT_PUSH_SHOWN_PATHS as EDGE_SHOWN_PATHS,
  gitPushShownPath as edgeShownPath,
} from "../gateway/gitPush.ts";
import * as edge from "../gateway/gitPushFraming.ts";
import { PUSH_ALPN as EDGE_PUSH_ALPN } from "../gateway/gitPushRoute.ts";
import { chunkedBody } from "../test/gitPushRaw.ts";
import {
  GIT_PUSH_SHOWN_PATHS,
  gitPushShownPath,
  PUSH_ALPN,
} from "./gitPushPath.ts";
import * as relay from "./pushFraming.ts";

const FIRST_RULE = "/** A request head's bounds";

function rules(file: string): string {
  const text = readFileSync(join(import.meta.dirname, file), "utf8");
  const at = text.indexOf(FIRST_RULE);
  assert.ok(at > 0, `${file} has its rules`);
  return text.slice(at);
}

test("the relay's framing module is the edge's, line for line below its header", () => {
  assert.equal(rules("pushFraming.ts"), rules("../gateway/gitPushFraming.ts"));
  assert.deepEqual(Object.keys(relay).sort(), Object.keys(edge).sort());
});

test("the relay's shown paths and ALPN are the edge's", () => {
  assert.deepEqual(GIT_PUSH_SHOWN_PATHS, EDGE_SHOWN_PATHS);
  assert.equal(PUSH_ALPN, EDGE_PUSH_ALPN);
  for (const url of [
    "/github-git/o/r.git/info/refs?service=git-receive-pack",
    "/github-git/o/r/git-receive-pack",
    "/github-git/o/r.git/git-upload-pack",
    "/github-git/",
    "/v1/messages",
    "/github-git/o/r/info/refs?x=/git-receive-pack",
  ])
    assert.equal(gitPushShownPath(url), edgeShownPath(url), url);
});

const HEADS = [
  "POST /github-git/o/r.git/git-receive-pack HTTP/1.1\r\nHost: 127.0.0.1:1\r\nTransfer-Encoding: chunked\r\nContent-Type: application/x-git-receive-pack-request\r\n\r\nbody",
  "GET /github-git/o/r.git/info/refs?service=git-receive-pack HTTP/1.1\r\nHost: x\r\n\r\n",
  "GET /github-git/o/r HTTP/1.1\r\nHost: x\r\n",
  "GET /github-git/o/r HTTP/1.0\r\nHost: x\r\n\r\n",
  "GET github-git/o/r HTTP/1.1\r\n\r\n",
  "POST /github-git/o/r HTTP/1.1\r\nHost: x\r\n folded\r\n\r\n",
  "POST /github-git/o/r HTTP/1.1\r\nBad Name: x\r\n\r\n",
  "POST /github-git/o/r HTTP/1.1\r\nX: a\0b\r\n\r\n",
  "POST /github-git/o/r HTTP/1.1\r\nNoColon\r\n\r\n",
  "POST /github-git/o/r HTTP/1.1\r\nX:   padded \t\r\n\r\n",
  `POST /github-git/o/r HTTP/1.1\r\nX: ${"a".repeat(17 * 1024)}\r\n\r\n`,
  `POST /github-git/o/r HTTP/1.1\r\nX: ${"a".repeat(17 * 1024)}`,
  `POST /github-git/o/r HTTP/1.1\r\n${"X: y\r\n".repeat(101)}\r\n`,
  `POST /github-git/o/r HTTP/1.1\r\n${"X: y\r\n".repeat(100)}\r\n`,
  `POST /github-git/o/r HTTP/1.1\r\n${"X: y\r\n".repeat(102)}`,
];

test("request heads parse the same on both hops, at every cut", () => {
  for (const head of HEADS) {
    const bytes = Buffer.from(head, "latin1");
    for (const cut of new Set([
      bytes.length,
      bytes.length - 1,
      bytes.length - 3,
      Math.floor(bytes.length / 2),
      1,
    ])) {
      const part = bytes.subarray(0, Math.max(0, cut));
      assert.deepEqual(
        relay.parseRequestHead(part),
        edge.parseRequestHead(part),
        `${JSON.stringify(head.slice(0, 40))} cut ${cut}`,
      );
    }
  }
});

test("response heads parse the same on both hops", () => {
  for (const head of [
    "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ntransfer-encoding: chunked\r\n\r\n",
    "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 403 Forbidden\r\n\r\n",
    "HTTP/1.1 403\r\ncontent-length: 4\r\n\r\nnope",
    "HTTP/1.0 200 OK\r\n\r\n",
    "HTTP/1.1 099 Low\r\n\r\n",
    "HTTP/1.1 200 OK\r\n",
    `HTTP/1.1 200 OK\r\nx: ${"a".repeat(65 * 1024)}\r\n\r\n`,
  ]) {
    const bytes = Buffer.from(head, "latin1");
    assert.deepEqual(
      relay.parseResponseHead(bytes),
      edge.parseResponseHead(bytes),
      head.slice(0, 30),
    );
  }
});

test("request and response framing agree on both hops", () => {
  const cases: [string, string[]][] = [
    ["POST", ["Transfer-Encoding", "chunked"]],
    ["POST", ["transfer-encoding", "CHUNKED"]],
    ["POST", ["Transfer-Encoding", "gzip, chunked"]],
    ["POST", ["Content-Length", "10", "Content-Length", "10"]],
    ["POST", ["Content-Length", "10", "Transfer-Encoding", "chunked"]],
    ["POST", ["Content-Length", "+10"]],
    ["POST", ["Content-Length", "1234567890123456"]],
    ["POST", ["Content-Length", "42"]],
    ["POST", []],
    ["GET", ["Content-Length", "0"]],
    ["GET", ["Content-Length", "3"]],
    ["GET", ["Transfer-Encoding", "chunked"]],
  ];
  for (const [method, rawHeaders] of cases)
    assert.deepEqual(
      relay.requestFraming(method, rawHeaders),
      edge.requestFraming(method, rawHeaders),
      `${method} ${rawHeaders.join(" ")}`,
    );
  for (const [status, rawHeaders] of [
    [204, ["content-length", "5"]],
    [304, ["transfer-encoding", "chunked"]],
    [200, ["transfer-encoding", "chunked"]],
    [200, ["transfer-encoding", "gzip"]],
    [200, ["content-length", "3", "content-length", "4"]],
    [200, ["content-length", "3", "content-length", "3"]],
    [200, []],
  ] as [number, string[]][])
    assert.deepEqual(
      relay.responseFraming(status, rawHeaders),
      edge.responseFraming(status, rawHeaders),
      `${status} ${rawHeaders.join(" ")}`,
    );
});

type Framing = edge.Framing;

/** Feeds `pieces` to a tracker: every return value and the final state. */
function trace(
  make: (framing: Framing, options: { trailers: boolean }) => edge.BodyTracker,
  framing: Framing,
  pieces: readonly Buffer[],
) {
  const tracker = make(framing, { trailers: false });
  const steps = pieces.map((piece) => ({
    end: tracker.feed(piece),
    payload: tracker.payload,
    pending: tracker.pending,
    done: tracker.done,
    error: tracker.error,
  }));
  return steps;
}

/** `bytes` cut at `cuts`, in order. */
function cutAt(bytes: Buffer, cuts: readonly number[]): Buffer[] {
  const pieces: Buffer[] = [];
  let from = 0;
  for (const cut of [...cuts, bytes.length]) {
    pieces.push(bytes.subarray(from, cut));
    from = cut;
  }
  return pieces;
}

/** Where the message ends across pieces, from their return values. */
function endOffset(
  steps: ReturnType<typeof trace>,
  pieces: readonly Buffer[],
): number {
  let offset = 0;
  for (const [i, step] of steps.entries()) {
    if (step.end >= 0 && step.done) return offset + step.end;
    offset += pieces[i]!.length;
  }
  return -1;
}

function compare(
  framing: Framing,
  pieces: readonly Buffer[],
  label: string,
): ReturnType<typeof trace> {
  const ours = trace(relay.bodyTracker, framing, pieces);
  assert.deepEqual(ours, trace(edge.bodyTracker, framing, pieces), label);
  return ours;
}

test("body trackers find the same end, payload and pending on both hops, for chunked and CL bodies at every split", () => {
  const small = chunkedBody(randomBytes(40), [7, 1, 13], true);
  const tail = Buffer.from("trailing bytes after the message");
  const message = Buffer.concat([small, tail]);
  // Every single cut and every pair of cuts: size lines, extensions, CRLFs
  // and the last-chunk split anywhere.
  for (let a = 0; a <= message.length; a++)
    for (let b = a; b <= message.length; b += 3) {
      const pieces = cutAt(message, b === a ? [a] : [a, b]);
      const steps = compare({ kind: "chunked" }, pieces, `cuts ${a},${b}`);
      assert.equal(endOffset(steps, pieces), small.length, `cuts ${a},${b}`);
      assert.equal(steps.at(-1)!.payload, 40);
    }
  // A CL body, cut everywhere.
  const body = randomBytes(64);
  const withTail = Buffer.concat([body, tail]);
  for (let a = 0; a <= withTail.length; a++) {
    const pieces = cutAt(withTail, [a]);
    const steps = compare(
      { kind: "length", length: body.length },
      pieces,
      `CL cut ${a}`,
    );
    assert.equal(endOffset(steps, pieces), body.length, `CL cut ${a}`);
    assert.equal(steps.at(-1)!.payload, body.length);
  }
});

test("body trackers agree on a 3 MiB irregular chunked body and a CL body in irregular reads", () => {
  const data = randomBytes(3 * 1024 * 1024);
  const sizes = [1, 4093, 65_536, 17, 300_000, 2, 8191, 131_072];
  const chunked = chunkedBody(data, sizes, true);
  const reads = [1, 3, 5, 64 * 1024, 7, 16_384, 2, 100_003];
  const cuts: number[] = [];
  for (let at = 0, i = 0; ; i++) {
    at += reads[i % reads.length]!;
    if (at >= chunked.length) break;
    cuts.push(at);
  }
  const pieces = cutAt(chunked, cuts);
  const steps = compare({ kind: "chunked" }, pieces, "3 MiB chunked");
  assert.equal(endOffset(steps, pieces), chunked.length);
  assert.equal(steps.at(-1)!.payload, data.length);
  const clPieces = cutAt(
    data,
    cuts.filter((cut) => cut < data.length),
  );
  const clSteps = compare(
    { kind: "length", length: data.length },
    clPieces,
    "3 MiB CL",
  );
  assert.equal(endOffset(clSteps, clPieces), data.length);
});

test("body trackers fail the same way on both hops", () => {
  for (const bad of [
    `${"1".repeat(17)}\r\n`,
    `1;${"x".repeat(4100)}\r\n`,
    "zz\r\n",
    "3\r\nabcX",
    "3\nabc\r\n",
    "0\r\nTrailer: x\r\n\r\n",
  ]) {
    const bytes = Buffer.from(bad, "latin1");
    for (const cut of [1, Math.floor(bytes.length / 2), bytes.length]) {
      const steps = compare(
        { kind: "chunked" },
        cutAt(bytes, [cut]),
        `${JSON.stringify(bad.slice(0, 20))} cut ${cut}`,
      );
      assert.ok(steps.at(-1)!.error, JSON.stringify(bad.slice(0, 20)));
    }
  }
});

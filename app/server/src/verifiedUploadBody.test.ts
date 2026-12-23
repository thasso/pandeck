/** The raw verified body (Task-1713): fresh pieces, last piece only after the digest, retire. */
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { VerifiedUploadBody } from "./verifiedUploadBody.ts";

const MIB = 1024 * 1024;
const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

function bytesOf(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i % 251;
  return bytes;
}

async function drain(body: VerifiedUploadBody) {
  const reader = body.stream.getReader();
  const pieces: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { pieces, error: undefined };
      pieces.push(value);
    }
  } catch (error) {
    return { pieces, error };
  }
}

test("sends the exact bytes in fresh pieces of at most 1 MiB and completes", async () => {
  const source = bytesOf(2 * MIB + 17);
  const body = new VerifiedUploadBody(source, sha256(source));
  expect(body.contentLength).toBe(source.byteLength);
  const { pieces, error } = await drain(body);
  expect(error).toBeUndefined();
  expect(pieces.map((piece) => piece.byteLength)).toEqual([MIB, MIB, 17]);
  for (const piece of pieces) expect(piece.buffer).not.toBe(source.buffer);
  expect(Buffer.concat(pieces).equals(Buffer.from(source))).toBe(true);
  expect(body.state).toBe("completed");
});

test("a digest mismatch never hands over the last piece", async () => {
  const source = bytesOf(MIB + 5);
  const body = new VerifiedUploadBody(source, "0".repeat(64));
  const { pieces, error } = await drain(body);
  expect(pieces.map((piece) => piece.byteLength)).toEqual([MIB]);
  expect(String(error)).toContain("do not match the approved digest");
  expect(body.state).toBe("errored");
});

test("a one-piece body that does not match sends nothing", async () => {
  const source = bytesOf(10);
  const body = new VerifiedUploadBody(source, sha256(bytesOf(11)));
  const { pieces, error } = await drain(body);
  expect(pieces).toEqual([]);
  expect(error).toBeDefined();
  expect(body.state).toBe("errored");
});

test("retire is synchronous, idempotent and stops a pending body", async () => {
  const source = bytesOf(3 * MIB);
  const body = new VerifiedUploadBody(source, sha256(source));
  const reader = body.stream.getReader();
  await reader.read();
  body.retire();
  body.retire();
  expect(body.state).toBe("errored");
  expect(body.signal.aborted).toBe(true);
  await expect(reader.read()).rejects.toThrow("retired");
});

test("retiring a completed body keeps it completed", async () => {
  const source = bytesOf(4);
  const body = new VerifiedUploadBody(source, sha256(source));
  await drain(body);
  body.retire();
  expect(body.state).toBe("completed");
  expect(body.signal.aborted).toBe(true);
});

test("a cancelled body is cancelled", async () => {
  const source = bytesOf(2 * MIB);
  const body = new VerifiedUploadBody(source, sha256(source));
  await body.stream.cancel();
  expect(body.state).toBe("cancelled");
});

test("refuses a digest that is not 64 lowercase hex", () => {
  expect(() => new VerifiedUploadBody(bytesOf(1), "ABC")).toThrow(TypeError);
});

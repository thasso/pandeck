/**
 * Bounded, cooperative DOCX/HTML extraction shared by local and edge Google
 * reads, plus a synchronous entry for short Calendar descriptions.
 */
import { setImmediate } from "node:timers/promises";
import { createInflateRaw } from "node:zlib";

export interface AttachmentExtractionLimits {
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxEntries: number;
}
export const ATTACHMENT_EXTRACTION_LIMITS: Readonly<AttachmentExtractionLimits> =
  Object.freeze({
    maxEntryBytes: 256 * 1024,
    maxTotalBytes: 2 * 1024 * 1024,
    maxEntries: 256,
  });
export class AttachmentExtractionTooLarge extends Error {}
export interface ExtractedAttachment {
  text: string;
  truncated: boolean;
}
async function checkpoint(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await setImmediate();
  signal?.throwIfAborted();
}

/** Incremental linear scanner. Tags/entities have bounded retained state. */
class MarkupScanner {
  private output: string[] = [];
  private count = 0;
  private tag: string | undefined;
  private entity: string | undefined;
  private suppressed: string | undefined;
  private rawCloseIndex = 0;
  truncated = false;
  constructor(
    private maxChars: number,
    private html: boolean,
  ) {}
  private emit(value: string) {
    if (this.suppressed) return;
    for (const char of value) {
      const previous = this.output.at(-1);
      if (
        (char === " " || char === "\t" || char === "\r") &&
        (!previous || previous === " " || previous === "\n")
      )
        continue;
      if (this.count >= this.maxChars) {
        this.truncated = true;
        return;
      }
      this.output.push(char === "\t" || char === "\r" ? " " : char);
      this.count += char.length;
    }
  }
  async feed(value: string, signal?: AbortSignal) {
    for (let i = 0; i < value.length && !this.truncated; i++) {
      if (i % 16_384 === 0) await checkpoint(signal);
      if (this.step(value[i]!)) i--;
    }
  }
  /** The same per-code-unit rules as `feed`, without checkpoints. */
  feedSync(value: string) {
    for (let i = 0; i < value.length && !this.truncated; i++)
      if (this.step(value[i]!)) i--;
  }
  /** Consume one UTF-16 code unit; true means re-read it (aborted entity). */
  private step(char: string): boolean {
    if (this.suppressed) {
      // Raw script/style text is not nested markup. Retain only a cursor
      // into its own closing marker, including across feed boundaries.
      const marker = `</${this.suppressed}`;
      if (this.rawCloseIndex === marker.length && char === ">") {
        this.suppressed = undefined;
        this.rawCloseIndex = 0;
        this.emit(" ");
      } else if (
        this.rawCloseIndex === marker.length &&
        /[\t\n\f\r ]/.test(char)
      ) {
        // Whitespace before the closing '>' needs no retained buffer.
      } else if (char.toLowerCase() === marker[this.rawCloseIndex]) {
        this.rawCloseIndex++;
      } else this.rawCloseIndex = char === "<" ? 1 : 0;
      return false;
    }
    if (this.tag !== undefined) {
      if (char === ">") {
        const name = this.tag
          .trim()
          .toLowerCase()
          .split(/\s/, 1)[0]
          ?.replace(/\/$/, "");
        if (this.html && (name === "script" || name === "style"))
          this.suppressed = name;
        else
          this.emit(
            name === "w:tab" || name === "/w:tc"
              ? "\t"
              : ["w:br", "/w:p", "/w:tr", "br", "/p", "/div"].includes(
                    name ?? "",
                  )
                ? "\n"
                : " ",
          );
        this.tag = undefined;
      } else if (this.tag.length < 64) this.tag += char;
    } else if (this.entity !== undefined) {
      if (char === ";") {
        const named: Record<string, string> = {
          nbsp: " ",
          amp: "&",
          lt: "<",
          gt: ">",
          quot: '"',
          "#39": "'",
        };
        const entity = this.entity;
        const numeric = /^#(?:x[0-9a-f]+|[0-9]+)$/i.test(entity);
        const code = numeric
          ? Number.parseInt(
              entity.slice(entity[1]?.toLowerCase() === "x" ? 2 : 1),
              entity[1]?.toLowerCase() === "x" ? 16 : 10,
            )
          : 0;
        this.emit(
          named[entity] ??
            (numeric && code <= 0x10ffff
              ? String.fromCodePoint(code)
              : `&${entity};`),
        );
        this.entity = undefined;
      } else if (this.entity.length >= 30 || char === "<" || char === "&") {
        this.emit(`&${this.entity}`);
        this.entity = undefined;
        return true;
      } else this.entity += char;
    } else if (char === "<") this.tag = "";
    else if (char === "&") this.entity = "";
    else this.emit(char);
    return false;
  }
  finish(): ExtractedAttachment {
    if (this.entity) this.emit(`&${this.entity}`);
    this.entity = undefined;
    this.truncated ||= this.tag !== undefined || this.suppressed !== undefined;
    return {
      text: this.output
        .join("")
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
      truncated: this.truncated,
    };
  }
}

export async function readHtmlText(
  buffer: Buffer,
  limits: AttachmentExtractionLimits,
  maxChars: number,
  signal?: AbortSignal,
): Promise<ExtractedAttachment> {
  const scanner = new MarkupScanner(maxChars, true);
  const cap = Math.min(
    buffer.length,
    limits.maxEntryBytes,
    limits.maxTotalBytes,
  );
  const decoder = new TextDecoder();
  for (let i = 0; i < cap && !scanner.truncated; i += 16_384) {
    await scanner.feed(
      decoder.decode(buffer.subarray(i, Math.min(cap, i + 16_384)), {
        stream: true,
      }),
      signal,
    );
  }
  await scanner.feed(decoder.decode(), signal);
  const result = scanner.finish();
  result.truncated ||= cap < buffer.length;
  return result;
}

/**
 * Plain text of a short HTML field (Calendar and Meet calendar-match
 * descriptions): the same scanner over the whole input, with no input cap and
 * no checkpoints. `…` is appended exactly when the scanner truncated.
 */
export function htmlToText(value: string, maxChars: number): string {
  const scanner = new MarkupScanner(maxChars, true);
  scanner.feedSync(value);
  const { text, truncated } = scanner.finish();
  return truncated ? `${text}…` : text;
}

/** Fixed-size native output chunks, destroyed on early completion or abort. */
async function* inflated(
  compressed: Buffer,
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const stream = createInflateRaw({ chunkSize: 16_384 });
  const abort = () =>
    stream.destroy(
      signal?.reason instanceof Error
        ? signal.reason
        : new Error("Attachment extraction aborted"),
    );
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    stream.end(compressed);
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      yield chunk as Buffer;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    stream.destroy();
  }
}

/** Collect only required XML metadata, then read the document first. */
export async function readDocxText(
  buffer: Buffer,
  limits: AttachmentExtractionLimits,
  maxChars: number,
  signal?: AbortSignal,
): Promise<ExtractedAttachment> {
  await checkpoint(signal);
  let end = -1;
  for (
    let i = buffer.length - 22;
    i >= Math.max(0, buffer.length - 66_000);
    i--
  )
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new AttachmentExtractionTooLarge();
  let offset = buffer.readUInt32LE(end + 16);
  let count = 0;
  const entries: { name: string; method: number; compressed: Buffer }[] = [];
  while (
    offset + 46 <= buffer.length &&
    buffer.readUInt32LE(offset) === 0x02014b50
  ) {
    await checkpoint(signal);
    if (++count > limits.maxEntries) throw new AttachmentExtractionTooLarge();
    const method = buffer.readUInt16LE(offset + 10);
    const size = buffer.readUInt32LE(offset + 20);
    const length = buffer.readUInt16LE(offset + 28);
    const next =
      offset +
      46 +
      length +
      buffer.readUInt16LE(offset + 30) +
      buffer.readUInt16LE(offset + 32);
    if (next > buffer.length) throw new AttachmentExtractionTooLarge();
    const name =
      length <= 128
        ? buffer.toString("utf8", offset + 46, offset + 46 + length)
        : "";
    const local = buffer.readUInt32LE(offset + 42);
    offset = next;
    if (!/^word\/(document|header\d*|footer\d*)\.xml$/i.test(name)) continue;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50)
      throw new AttachmentExtractionTooLarge();
    const start =
      local +
      30 +
      buffer.readUInt16LE(local + 26) +
      buffer.readUInt16LE(local + 28);
    if (start + size > buffer.length) throw new AttachmentExtractionTooLarge();
    entries.push({
      name,
      method,
      compressed: buffer.subarray(start, start + size),
    });
  }
  if (
    !entries.some((entry) => entry.name.toLowerCase() === "word/document.xml")
  )
    throw new AttachmentExtractionTooLarge();
  entries.sort((a, b) =>
    a.name.toLowerCase() === "word/document.xml"
      ? -1
      : b.name.toLowerCase() === "word/document.xml"
        ? 1
        : a.name.localeCompare(b.name),
  );
  const scanner = new MarkupScanner(maxChars, false);
  let total = 0;
  let truncated = false;
  for (const entry of entries) {
    let size = 0;
    const decoder = new TextDecoder();
    const chunks =
      entry.method === 0
        ? [entry.compressed]
        : entry.method === 8
          ? inflated(entry.compressed, signal)
          : [];
    try {
      for await (const chunk of chunks) {
        const allowed = Math.min(
          chunk.length,
          limits.maxEntryBytes - size,
          limits.maxTotalBytes - total,
        );
        await scanner.feed(
          decoder.decode(chunk.subarray(0, allowed), { stream: true }),
          signal,
        );
        size += allowed;
        total += allowed;
        if (
          scanner.truncated ||
          allowed < chunk.length ||
          size >= limits.maxEntryBytes ||
          total >= limits.maxTotalBytes
        ) {
          truncated = true;
          break;
        }
      }
    } catch {
      signal?.throwIfAborted();
      // A malformed archive may retain an already usable bounded prefix.
      if (!scanner.finish().text) throw new AttachmentExtractionTooLarge();
      truncated = true;
    }
    await scanner.feed(decoder.decode(), signal);
    if (truncated || scanner.truncated) break;
    await scanner.feed("\n\n", signal);
  }
  const result = scanner.finish();
  result.truncated ||= truncated;
  if (!result.text && result.truncated)
    throw new AttachmentExtractionTooLarge();
  return result;
}

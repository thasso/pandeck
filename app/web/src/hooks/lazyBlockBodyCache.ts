const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 1024;
const MAX_DEPTH = 64;

type CachedBody = { content: unknown; bytes: number };

/**
 * Estimate the size of the parsed JSON payload, without encoding or copying it.
 * Four bytes per UTF-16 code unit covers the raw string in UTF-8 or UTF-16.
 * Nested inputs also charge for keys, values and container slots. Extremely
 * deep or non-JSON inputs are not reusable. This is not a JS heap measurement.
 */
function payloadBytes(value: unknown, remaining: number, depth = 0): number {
  if (remaining < 0 || depth > MAX_DEPTH) return Infinity;
  if (typeof value === "string") return 4 * value.length;
  if (value === null || typeof value === "boolean") return 4;
  if (typeof value === "number") return 8;
  if (typeof value !== "object") return Infinity;

  let bytes = 16;
  if (Array.isArray(value)) {
    bytes += 8 * value.length;
    if (bytes > remaining) return bytes;
    for (const item of value as unknown[]) {
      bytes += payloadBytes(item, remaining - bytes, depth + 1);
      if (bytes > remaining) break;
    }
  } else {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return Infinity;
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      bytes += 16 + 4 * key.length;
      bytes += payloadBytes(record[key], remaining - bytes, depth + 1);
      if (bytes > remaining) break;
    }
  }
  return bytes;
}

/** Reusable replies only. A fetched body can outlive eviction in the reducer. */
export class LazyBlockBodyCache {
  private readonly entries = new Map<string, CachedBody>();
  private bytes = 0;

  /** Lifecycle checks do not promote entries. */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): CachedBody | undefined {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  set(key: string, content: unknown): void {
    const previous = this.entries.get(key);
    if (previous) {
      this.bytes -= previous.bytes;
      this.entries.delete(key);
    }
    let bytes: number;
    try {
      bytes = payloadBytes(content, MAX_BYTES);
    } catch {
      // A malformed value must not stop the authoritative reply rendering.
      return;
    }
    if (bytes > MAX_BYTES) return;

    this.entries.set(key, { content, bytes });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= MAX_BYTES && this.entries.size <= MAX_ENTRIES) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }
}

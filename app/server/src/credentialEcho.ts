/** Byte patterns used for collected upstream answers. No provider dependencies. */
const WIDTH = 16;
export const CREDENTIAL_REDACTED = "[redacted]";
export const CREDENTIAL_ECHO = "credential_echo";
const MARKER = Buffer.from(CREDENTIAL_REDACTED);

export function credentialForms(secret: string, basicUser?: string): Buffer[] {
  const base64 = (bytes: Buffer): string[] => {
    const padded = bytes.toString("base64");
    return [padded, padded.replace(/=+$/, ""), bytes.toString("base64url")];
  };
  const bytes = Buffer.from(secret);
  // Match the UTF-8 conversion of any lone surrogate before URI encoding.
  const raw = bytes.toString("utf8");
  const forms = [
    raw,
    encodeURIComponent(raw),
    JSON.stringify(secret).slice(1, -1),
    ...base64(bytes),
  ];
  if (basicUser !== undefined)
    forms.push(...base64(Buffer.from(`${basicUser}:${secret}`)));
  return [...new Set(forms)].filter(Boolean).map((form) => Buffer.from(form));
}

type Scrubbed<T> =
  | { kind: "clean" | "scrubbed"; body: T; truncated: boolean }
  | { kind: "too_large"; credentialEcho: boolean }
  | { kind: "unsafe" };

/** Optional aggregate instrumentation for the deterministic work tests. */
interface Work {
  trieProbes: number;
  transitionSlots: number;
  scannedBytes: number;
}

/**
 * Aho-Corasick over byte windows. A state represents a trie prefix. Its
 * failure state is the longest proper suffix that is also a prefix. A BFS
 * fills all missing transitions from the failure state's row and makes the
 * state report the longest pattern ending here (shorter hits are contained).
 *
 * Rows are persistent 16-by-16 tables. A state copies the top 16 slots from
 * its failure row, then copies only groups for which it has its own edges.
 * This gives a fixed two transition lookups per input byte without allocating
 * 256 slots for every trie state. A leaf shares its entire failure row.
 */
export function credentialMatcher(forms: readonly Buffer[], work?: Work) {
  // Exactly one pattern starts at each eligible offset (or one whole short
  // form). A linked list of children costs at most 256 probes per trie step.
  const windows = forms.reduce(
    (n, form) =>
      n + (form.length === 0 ? 0 : Math.max(1, form.length - WIDTH + 1)),
    0,
  );
  const capacity = 1 + WIDTH * windows;
  const first = new Uint32Array(capacity);
  const next = new Uint32Array(capacity);
  const edge = new Uint8Array(capacity);
  const lengths = new Uint8Array(capacity);
  let states = 1;
  let trieProbes = 0;
  for (const form of forms) {
    const length = Math.min(form.length, WIDTH);
    if (!length) continue;
    for (let start = 0; start + length <= form.length; start++) {
      let state = 0;
      for (let at = start; at < start + length; at++) {
        const byte = form[at]!;
        let child = first[state]!;
        while (child !== 0 && edge[child] !== byte) {
          trieProbes++;
          child = next[child]!;
        }
        if (child) trieProbes++;
        else {
          child = states++;
          edge[child] = byte;
          next[child] = first[state]!;
          first[state] = child;
        }
        state = child;
      }
      lengths[state] = length;
    }
  }
  // The number of copied groups is at most the number of trie edges. The
  // initial zero group and top row make an all-root transition table.
  const top = new Uint32Array(states * 16);
  const groups = new Uint32Array(states * 16);
  const rows = new Uint32Array(states);
  const queue = new Uint32Array(states);
  const failure = new Uint32Array(states);
  const groupOwner = new Uint32Array(16);
  let topUsed = 16;
  let groupsUsed = 16;
  let queued = 1;
  for (let head = 0; head < queued; head++) {
    const state = queue[head]!;
    const fallback = failure[state]!;
    const fallbackRow = rows[fallback]!;
    const length = Math.max(lengths[state]!, lengths[fallback]!);
    lengths[state] = length;
    let child = first[state]!;
    if (!child) {
      rows[state] = fallbackRow;
      continue;
    }
    const row = topUsed;
    topUsed += 16;
    top.copyWithin(row, fallbackRow, fallbackRow + 16);
    rows[state] = row;
    for (; child; child = next[child]!) {
      const byte = edge[child]!;
      const high = byte >> 4;
      const low = byte & 15;
      const inherited = top[fallbackRow + high]!;
      failure[child] = groups[inherited + low]!;
      queue[queued++] = child;
      if (groupOwner[high] !== row) {
        const group = groupsUsed;
        groupsUsed += 16;
        groups.copyWithin(group, inherited, inherited + 16);
        top[row + high] = group;
        groupOwner[high] = row;
      }
      groups[top[row + high]! + low] = child;
    }
  }
  // Small tries use one lookup per byte, with at most 1 MiB for the dense
  // table. Otherwise only the root gets a flat row. Pack the longest hit
  // length into the low five bits of each transition to avoid a second
  // lookup for the match length on either path.
  const dense = states <= 1024;
  const flat = new Uint32Array((dense ? states : 1) * 256);
  for (let at = 0; at < groupsUsed; at++) {
    const state = groups[at]!;
    groups[at] = (state << 5) | lengths[state]!;
  }
  for (let state = 0; state < (dense ? states : 1); state++) {
    const row = rows[state]!;
    for (let byte = 0; byte < 256; byte++)
      flat[(state << 8) | byte] =
        groups[top[row + (byte >> 4)]! + (byte & 15)]!;
  }
  if (work) {
    work.trieProbes += trieProbes;
    work.transitionSlots += topUsed + 2 * groupsUsed - 32 + flat.length;
  }

  function holds(body: Buffer): boolean {
    let state = 0;
    const length = body.length;
    for (let at = 0; at < length; at++) {
      const byte = body[at]!;
      const transition =
        dense || state === 0
          ? flat[(state << 8) | byte]!
          : groups[top[rows[state]! + (byte >> 4)]! + (byte & 15)]!;
      if ((transition & 31) !== 0) {
        if (work) work.scannedBytes += at + 1;
        return true;
      }
      state = transition >>> 5;
    }
    if (work) work.scannedBytes += length;
    return false;
  }

  function scrub(
    body: Buffer,
    maxBytes: number,
    cut = false,
  ): Scrubbed<Buffer> {
    // With cut enabled, retain enough lookahead to check a marker straddling
    // the cut whole. Stop on overflow and check the prefix already written.
    const cap = cut ? maxBytes + MARKER.length - 1 : maxBytes;
    let output: Buffer | undefined;
    let size = 0;
    let cutAt = maxBytes;
    let from = 0;
    let start = -1;
    let state = 0;
    let coverage = 0;
    const length = body.length;
    const reserve = (need: number): void => {
      if (output && output.length >= need) return;
      const next = Buffer.allocUnsafe(
        Math.min(cap, Math.max(need, (output?.length ?? 128) * 2)),
      );
      output?.copy(next, 0, 0, size);
      output = next;
    };
    const copyGap = (end: number): boolean => {
      const length = end - from;
      const take = Math.min(length, cap - size);
      if (take !== length && !cut) return false;
      reserve(size + take);
      body.copy(output!, size, from, from + take);
      size += take;
      return take === length;
    };
    const appendMarker = (): boolean => {
      const end = size + MARKER.length;
      if (end > cap) return false;
      if (size < maxBytes && end > maxBytes) cutAt = size;
      reserve(end);
      MARKER.copy(output!, size);
      size = end;
      return true;
    };

    // A hit sets up to 16 low bits, marking bytes ending at the current
    // byte. The high bit finalizes the byte 15 places back: no future hit
    // can cover it. Contiguous coverage is one run even if a longer hit
    // arrived after a shorter one. The final 15 steps flush the delay.
    let fits = true;
    let at = 0;
    const flush = length + WIDTH - 1;
    for (; at < flush; at++) {
      coverage <<= 1;
      if (at < length) {
        const byte = body[at]!;
        const transition =
          dense || state === 0
            ? flat[(state << 8) | byte]!
            : groups[top[rows[state]! + (byte >> 4)]! + (byte & 15)]!;
        coverage |= (1 << (transition & 31)) - 1;
        state = transition >>> 5;
      }
      if (coverage & (1 << (WIDTH - 1))) {
        if (start < 0) start = at - (WIDTH - 1);
      } else if (start >= 0) {
        fits = copyGap(start) && appendMarker();
        if (!fits) break;
        from = at - (WIDTH - 1);
        start = -1;
      }
    }
    if (work) work.scannedBytes += Math.min(length, at + 1);
    if (fits && start >= 0) {
      fits = copyGap(start) && appendMarker();
      from = body.length;
    }
    if (fits && !output) {
      if (body.length <= maxBytes)
        return { kind: "clean", body, truncated: false };
      return cut
        ? { kind: "clean", body: body.subarray(0, maxBytes), truncated: true }
        : { kind: "too_large", credentialEcho: false };
    }
    if (fits) fits = copyGap(body.length);
    if (!fits && !cut) return { kind: "too_large", credentialEcho: true };
    const checked = output!.subarray(0, size);
    if (holds(checked)) return { kind: "unsafe" };
    if (cut && (!fits || size > maxBytes))
      return {
        kind: "scrubbed",
        body: checked.subarray(0, cutAt),
        truncated: true,
      };
    return { kind: "scrubbed", body: checked, truncated: false };
  }

  function scrubText(
    bytes: Buffer,
    maxBytes: number,
    boundUtf8 = true,
  ): Scrubbed<string> {
    const result = scrub(bytes, maxBytes);
    if (!("body" in result)) return result;
    const body = result.body.toString("utf8");
    // UTF-8 conversion of an ill-formed response can introduce U+FFFD,
    // including next to a partial match. Check what the client will get.
    if (body.includes("\ufffd")) {
      const encoded = Buffer.from(body);
      if (holds(encoded)) return { kind: "unsafe" };
      if (boundUtf8 && encoded.length > maxBytes)
        return {
          kind: "too_large",
          credentialEcho: result.kind === "scrubbed",
        };
    }
    return { ...result, body };
  }

  return {
    scrub,
    scrubText,
    holds: (value: string) => holds(Buffer.from(value)),
  };
}

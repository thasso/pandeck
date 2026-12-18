/**
 * Structural privacy checks for what a test can see (summaries, cards, tool
 * output). Each private value is matched whole, never as a fragment that a
 * random ID or timestamp could contain by chance.
 */
import { expect } from "vitest";

export interface PrivateValues {
  /** Keys that must not appear at any depth. */
  keys?: readonly string[];
  /** Distinctive texts no string may contain (tokens, node IDs, upstream text). */
  texts?: readonly string[];
  /** Whole values no string may equal, ignoring case (a login). */
  values?: readonly string[];
  /** Whole numbers no number, or numeric string, may equal (a private ID). */
  numbers?: readonly number[];
}

/** Every path in `value` that shows one of `secret`, as `path: why`. */
function leaks(value: unknown, secret: PrivateValues, path = "$"): string[] {
  if (typeof value === "string") {
    const found: string[] = [];
    for (const text of secret.texts ?? [])
      if (value.includes(text)) found.push(`${path}: contains ${text}`);
    for (const whole of secret.values ?? [])
      if (value.toLowerCase() === whole.toLowerCase())
        found.push(`${path}: is ${whole}`);
    for (const number of secret.numbers ?? [])
      if (value === String(number)) found.push(`${path}: is ${number}`);
    return found;
  }
  if (typeof value === "number")
    return (secret.numbers ?? []).includes(value)
      ? [`${path}: is ${value}`]
      : [];
  if (Array.isArray(value))
    return value.flatMap((item, index) =>
      leaks(item, secret, `${path}[${index}]`),
    );
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, item]) => [
      ...((secret.keys ?? []).includes(key) ? [`${path}.${key}: key`] : []),
      ...leaks(item, secret, `${path}.${key}`),
    ]);
  return [];
}

/** Asserts that `value`, as JSON would carry it, shows none of `secret`. */
export function expectNoPrivateValues(
  value: unknown,
  secret: PrivateValues,
): void {
  expect(leaks(JSON.parse(JSON.stringify(value)), secret)).toEqual([]);
}

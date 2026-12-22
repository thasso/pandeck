export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function opaqueId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 1024 &&
    value.trim() !== "" &&
    !value.includes("\0")
  );
}

export function malformed(): Error {
  return new Error("Malformed Antigravity ACP message.");
}

export function duration(value: number | undefined, fallback: number): number {
  const ms = value ?? fallback;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new Error("Invalid Antigravity deadline.");
  }
  return ms;
}

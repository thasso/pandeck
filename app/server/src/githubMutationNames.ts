/** Trim, normalize and dedupe names without changing their order. */
export function normalizeNames(
  values: readonly string[] | undefined,
  shape: (value: string) => string,
): string[] {
  const out: string[] = [];
  for (const raw of values ?? []) {
    const value = shape(String(raw).trim()).trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

/** Logins are bare: a leading `@` is accepted and dropped. */
export function cleanLogins(values: readonly string[] | undefined): string[] {
  return normalizeNames(values, (value) => value.replace(/^@+/, ""));
}

/** `@me` means the authenticated user; `me` is an ordinary login. */
export function isSelfAlias(value: string): boolean {
  return /^@me$/i.test(String(value).trim());
}

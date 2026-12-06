/**
 * Short labels that tell same-provider accounts apart where only an icon fits
 * (the header's usage meters): "Default" → `D`, "Private account" → `PA`.
 *
 * An account that is the only one of its provider gets NO label — its provider
 * icon already names it. Labels are initials of the name's words, at most two;
 * when two accounts of one provider would share a label, each of those takes
 * the first two letters of its name instead, and a pair that still collides is
 * numbered in list order.
 */
export function accountAcronyms(
  accounts: readonly { id: string; name: string; provider: string }[],
): Map<string, string> {
  const byProvider = new Map<string, { id: string; name: string }[]>();
  for (const account of accounts) {
    const group = byProvider.get(account.provider) ?? [];
    group.push(account);
    byProvider.set(account.provider, group);
  }
  const labels = new Map<string, string>();
  for (const group of byProvider.values()) {
    if (group.length < 2) continue;
    let candidates = group.map((account) => initials(account.name));
    candidates = candidates.map((label, index) =>
      isShared(candidates, label) ? leadingLetters(group[index]!.name) : label,
    );
    candidates = candidates.map((label, index) =>
      isShared(candidates, label) ? `${label}${index + 1}` : label,
    );
    group.forEach((account, index) =>
      labels.set(account.id, candidates[index]!),
    );
  }
  return labels;
}

function words(name: string): string[] {
  return name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function initials(name: string): string {
  const parts = words(name);
  if (parts.length === 0) return "?";
  return parts
    .slice(0, 2)
    .map((word) => [...word][0]!.toUpperCase())
    .join("");
}

function leadingLetters(name: string): string {
  const letters = [...words(name).join("")];
  if (letters.length === 0) return "?";
  return letters[0]!.toUpperCase() + (letters[1]?.toLowerCase() ?? "");
}

function isShared(labels: readonly string[], label: string): boolean {
  return labels.indexOf(label) !== labels.lastIndexOf(label);
}

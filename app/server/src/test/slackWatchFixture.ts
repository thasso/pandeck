/** Generates a fake bearer value for the Watch adapter's token-type checks. */
export function fakeSlackWatchCredential(
  scenario: string,
  type: "user" | "bot" = "user",
): string {
  return [
    type === "user" ? "xoxp" : "xoxb",
    "synthetic-watch",
    scenario,
    "fixture",
  ].join("-");
}

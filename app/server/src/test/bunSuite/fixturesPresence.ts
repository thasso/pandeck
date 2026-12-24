import { test, type RunnerTestSuite } from "vitest";
import { fixtureProbeConfigProblem } from "./probeConfig.ts";

export type FixtureEvidence =
  { status: "none" | "declared" } | { status: "unknown"; diagnostic: string };

interface FixtureRegistry {
  constructor: { _definitions?: readonly unknown[] };
  get(suite: RunnerTestSuite): unknown;
}

function readRootRegistry(): FixtureRegistry {
  const symbols = Object.getOwnPropertySymbols(test).filter(
    (symbol) => symbol.description === "kChainableContext",
  );
  const symbol = symbols.length === 1 ? symbols[0] : undefined;
  const chain = (symbol &&
    Object.getOwnPropertyDescriptor(test, symbol)?.value) as
    { getFixtures?: () => unknown } | undefined;
  if (typeof chain?.getFixtures !== "function")
    throw new Error("Unrecognized Vitest chainable context");
  const root = chain.getFixtures() as FixtureRegistry | undefined;
  if (!root || typeof root.get !== "function")
    throw new Error("Missing Vitest fixture registry");
  return root;
}

export function fixtureEvidence(
  scopes: readonly RunnerTestSuite[],
  pool: unknown,
  isolate: unknown,
): FixtureEvidence {
  try {
    const problem = fixtureProbeConfigProblem(pool, isolate);
    if (problem) return { status: "unknown", diagnostic: problem };
    // Vitest 4.1.11 keeps the context's own fixture map private. In isolated
    // forks the constructor registry covers every built-in registration in
    // this file. Read only the effective map sizes, never a fixture value.
    const root = readRootRegistry();
    const definitions = root.constructor._definitions;
    if (!Array.isArray(definitions) || !definitions.includes(root)) {
      throw new Error(
        "The active Vitest fixture registry does not contain its root",
      );
    }
    let declared = false;
    for (const candidate of definitions as readonly unknown[]) {
      const registry = candidate as FixtureRegistry | undefined;
      if (
        !registry ||
        registry.constructor !== root.constructor ||
        typeof registry.get !== "function"
      ) {
        throw new Error("Unrecognized Vitest fixture registry member");
      }
      for (const suite of scopes) {
        const registrations = registry.get(suite);
        if (!(registrations instanceof Map))
          throw new Error("Unrecognized Vitest fixture registration map");
        declared ||= registrations.size > 0;
      }
    }
    return { status: declared ? "declared" : "none" };
  } catch (error) {
    return { status: "unknown", diagnostic: String(error) };
  }
}

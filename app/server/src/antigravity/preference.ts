import { shape } from "./workerContract.ts";

// Observed ACP choices, not a catalog or an entitlement check.
export const preferenceModels = [
  { id: "gemini-helium", label: "Helium" },
  { id: "gemini-4-hydrogen", label: "Hydrogen" },
] as const;
export const preferenceEfforts = ["low", "medium", "high", "xhigh"] as const;

type Preference = Readonly<{
  model: (typeof preferenceModels)[number]["id"];
  effort: (typeof preferenceEfforts)[number];
}>;

export function copyPreference(input: unknown): Preference | undefined {
  const fields = shape(input, ["model", "effort"]);
  if (!fields) return undefined;
  const prototype: unknown = Object.getPrototypeOf(fields);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const { model, effort } = fields;
  const knownModel = preferenceModels.find(({ id }) => id === model);
  const knownEffort = preferenceEfforts.find((id) => id === effort);
  if (!knownModel || !knownEffort) return undefined;
  return { model: knownModel.id, effort: knownEffort };
}

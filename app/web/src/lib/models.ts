import {
  type AppSettings,
  type ModelOption,
  modelKey,
  unavailableHarnessReason,
} from "@assistant/shared";

/**
 * Apply the user's model settings to the live registry list:
 * explicitly ordered models first (in their saved order), then any remaining
 * available models in default order, with hidden models removed.
 *
 * Used for the picker. The settings page works off the raw list so it can show
 * hidden models too.
 */
export function visibleModels(
  models: ModelOption[],
  settings: Pick<AppSettings, "models">,
): ModelOption[] {
  const { hidden, order } = settings.models;
  const hiddenSet = new Set(hidden);
  const rank = new Map(order.map((key, i) => [key, i]));
  return models
    .filter((model) => {
      if (unavailableHarnessReason(undefined, model.provider)) return false;
      // An exact Claude version hides with its alias; it has no row of its own.
      const key = modelKey(
        model.versionOf
          ? { provider: model.provider, id: model.versionOf }
          : model,
      );
      return !hiddenSet.has(key);
    })
    .sort((a, b) => {
      const ra = rank.get(modelKey(a)) ?? Infinity;
      const rb = rank.get(modelKey(b)) ?? Infinity;
      return ra - rb; // stable for equal ranks → preserves the incoming order
    });
}

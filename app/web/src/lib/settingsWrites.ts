import type { SettingsWrite } from "@assistant/shared";

/**
 * The path-addressed writes for `patch`: one per field it sets, at
 * `<prefix>.<field>` ([Task-1661](pa://task/1661)). A Settings section saves
 * only the leaves its action changes, never the rest of the section from this
 * window's copy. A field left `undefined` is not written.
 */
export function leafWrites(prefix: string, patch: object): SettingsWrite[] {
  return Object.entries(patch).flatMap(([field, value]) =>
    value === undefined ? [] : [{ path: `${prefix}.${field}`, value }],
  );
}

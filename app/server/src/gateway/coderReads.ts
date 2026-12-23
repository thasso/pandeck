import {
  coderObject,
  coderRows,
  isParameterName,
  PARAMETER_LIMIT,
  projectTemplate,
  projectVersions,
  projectWorkspace,
  readPresets,
  VALUE_LIMIT,
} from "./coderProjection.ts";
import { CoderRefusal, refuse } from "./coderRequest.ts";
import { isCoderId } from "./coderToken.ts";

export type Workspace = ReturnType<typeof projectWorkspace>;

/** Internal Coder reads. Workspace UUIDs are checked before using their build IDs. */
export function coderReads(
  json: (path: string, body?: string) => Promise<unknown>,
  ownerId: string,
) {
  async function namedWorkspace(name: string) {
    // Exact owner-scoped lookup, never a partial name or a paginated list.
    const row = coderObject(
      await json(
        `/api/v2/users/${ownerId}/workspace/${name}?include_deleted=false`,
      ),
    );
    if (row.owner_id !== ownerId) refuse("coder_not_owner");
    if (
      !isCoderId(row.id) ||
      typeof row.name !== "string" ||
      row.name.toLowerCase() !== name.toLowerCase()
    )
      refuse("coder_unexpected");
    return row.id;
  }
  return {
    namedWorkspace,
    async workspace(workspaceId: string): Promise<Workspace> {
      const row = coderObject(await json(`/api/v2/workspaces/${workspaceId}`));
      if (row.owner_id !== ownerId) refuse("coder_not_owner");
      if (row.id !== workspaceId) refuse("coder_unexpected");
      return projectWorkspace(row);
    },
    async template(templateId: string) {
      const template = projectTemplate(
        await json(`/api/v2/templates/${templateId}`),
      );
      if (template.id !== templateId) refuse("coder_unexpected");
      return template;
    },
    async versions(template: ReturnType<typeof projectTemplate>) {
      return projectVersions(
        await json(`/api/v2/templates/${template.id}/versions`),
        template,
      );
    },
    async versionTemplate(versionId: string) {
      const row = coderObject(
        await json(`/api/v2/templateversions/${versionId}`),
      );
      if (row.id !== versionId || typeof row.archived !== "boolean")
        refuse("coder_unexpected");
      if (row.archived || row.template_id == null) refuse("coder_gone");
      if (!isCoderId(row.template_id)) refuse("coder_unexpected");
      return row.template_id;
    },
    async requireUnusedName(name: string) {
      try {
        await namedWorkspace(name);
      } catch (error) {
        if (error instanceof CoderRefusal && error.code === "coder_gone")
          return;
        throw error;
      }
      refuse("coder_name_taken");
    },
    async buildParameters(workspace: Workspace) {
      const rows = coderRows(
        await json(
          `/api/v2/workspacebuilds/${workspace.latestBuild.id}/parameters`,
        ),
      );
      if (rows.length > PARAMETER_LIMIT) refuse("coder_unsupported_parameter");
      const previous = new Map<string, string>();
      for (const row of rows) {
        const { name, value } = coderObject(row);
        if (
          !isParameterName(name) ||
          typeof value !== "string" ||
          Buffer.byteLength(value) > VALUE_LIMIT ||
          previous.has(name)
        )
          refuse("coder_unexpected");
        previous.set(name, value);
      }
      return previous;
    },
    evaluate(versionId: string, inputs: ReadonlyMap<string, string>) {
      return json(
        `/api/v2/templateversions/${versionId}/dynamic-parameters/evaluate`,
        JSON.stringify({
          id: 0,
          inputs: Object.fromEntries(inputs),
          owner_id: ownerId,
        }),
      );
    },
    async presets(versionId: string) {
      return readPresets(
        await json(`/api/v2/templateversions/${versionId}/presets`),
      );
    },
  };
}

export type CoderReads = ReturnType<typeof coderReads>;

/**
 * `gateway_upload_begin` (Task-1470 D5): the product-neutral issuer of `/mcp`
 * upload addresses. It needs only the gateway user, reads no credential and
 * writes nothing to any product: staging bytes on the gateway is not a
 * write, so it is read-hinted, and consent rests on the write call's prompt,
 * which repeats every file's name, size and SHA-256 (D10).
 *
 * `/mcp` only and outside the tool exposure policy: the host lists and
 * admits it only while some tool with `uploadRefs` passes the caller's
 * policy, and the catalog, switches and grant scopes never see it.
 */
import {
  ToolError,
  type GatewayToolDescriptor,
  type ObjectSchema,
} from "./descriptor.ts";
import type { McpTransfers } from "./mcpTransfers.ts";
import { UPLOAD_MAX_BYTES } from "./uploads.ts";

export const GATEWAY_UPLOAD_BEGIN = "gateway_upload_begin";

const DESCRIPTION = [
  "Starts uploading files from your machine through the gateway, for a write tool that takes sourceUploadRef items (such as an uploadAttachment).",
  "Declare each file's destination fileName (the name it gets; to rename, declare the new name here), its size in bytes and its lowercase hex SHA-256: 1-10 files, at most 104857600 bytes in all.",
  "The answer gives each file a sourceUploadRef and a put.command. Within 120 seconds, run each command on its own, not chained with other commands, replacing <local file> with the file's path; it sends the file once, with its one-time secret on stdin.",
  "When every command has finished, call the write tool once with every sourceUploadRef of this answer and the same fileName, size and sha256. Unused uploads expire.",
].join(" ");

const inputSchema = {
  type: "object",
  properties: {
    files: {
      type: "array",
      description: "The files to upload, 1-10.",
      minItems: 1,
      maxItems: 10,
      items: {
        type: "object",
        properties: {
          fileName: {
            type: "string",
            maxLength: 255,
            description:
              "The destination file name: no leading or trailing space, control character, / or \\.",
          },
          size: {
            type: "integer",
            minimum: 1,
            maximum: UPLOAD_MAX_BYTES,
            description: "The file's size in bytes.",
          },
          sha256: {
            type: "string",
            pattern: "^[0-9a-f]{64}$",
            description: "The file's SHA-256, lowercase hex.",
          },
          mimeType: {
            type: "string",
            maxLength: 255,
            description: "Optional media type hint; not verified.",
          },
        },
        required: ["fileName", "size", "sha256"],
        additionalProperties: false,
      },
    },
  },
  required: ["files"],
  additionalProperties: false,
} as const satisfies ObjectSchema;

/** The issuer over `transfers`, the edge's one address registry. */
export function gatewayUploadBegin(
  transfers: Pick<McpTransfers, "begin">,
): GatewayToolDescriptor {
  return {
    name: GATEWAY_UPLOAD_BEGIN,
    description: DESCRIPTION,
    inputSchema,
    effect: "read",
    actionKey: "gateway:uploadBegin",
    integration: "gateway",
    mcpOnly: true,
    execute(params, ctx) {
      const begun = transfers.begin(params.files, ctx.transferCaller);
      if (!begun.ok)
        return Promise.reject(new ToolError(begun.message, begun.code));
      // Registered before the answer leaves: an unflushed answer discards
      // the upload at once (D6).
      ctx.onDelivered(begun.delivered);
      return Promise.resolve(begun.answer);
    },
  };
}

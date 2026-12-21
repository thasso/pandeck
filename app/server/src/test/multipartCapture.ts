/** Drain a request's multipart body as the fixture site would, preserving binary bytes. */
export async function captureMultipart(init: RequestInit | undefined): Promise<
  | {
      fileName: string;
      mediaType: string;
      bytes: Buffer;
      fields: [string, string][];
    }
  | undefined
> {
  const body = init?.body;
  const type = new Headers(init?.headers).get("content-type") ?? "";
  const form =
    body instanceof ReadableStream && type.startsWith("multipart/form-data")
      ? await new Response(body, {
          headers: { "content-type": type },
        }).formData()
      : body instanceof FormData
        ? body
        : undefined;
  if (!form) return undefined;
  const fields: [string, string][] = [];
  let file: File | undefined;
  for (const [name, value] of form.entries()) {
    if (typeof value === "string") fields.push([name, value]);
    else if (name === "file") file = value;
  }
  if (!file) return undefined;
  return {
    fileName: file.name,
    mediaType: file.type,
    bytes: Buffer.from(await file.arrayBuffer()),
    fields,
  };
}

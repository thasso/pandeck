/** Read MIME from the actual file-part header, before File.type canonicalizes it. */
function wireFileType(body: Buffer, contentType: string): string | undefined {
  const match = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) throw new Error("multipart capture: missing boundary");
  const marker = Buffer.from(`\r\n--${boundary}`, "latin1");
  let at = marker.length - 2;
  if (!body.subarray(0, at).equals(marker.subarray(2)))
    throw new Error("multipart capture: missing opening boundary");

  let mime: string | undefined;
  while (body.toString("latin1", at, at + 2) === "\r\n") {
    const headersEnd = body.indexOf("\r\n\r\n", at + 2);
    if (headersEnd < 0)
      throw new Error("multipart capture: missing part headers");
    const headers = body.toString("latin1", at + 2, headersEnd);
    if (
      /^content-disposition:[ \t]*form-data;[ \t]*name="file";[ \t]*filename=/im.test(
        headers,
      )
    )
      mime = /^content-type:[ \t]*([^\r\n]*)/im.exec(headers)?.[1];

    let next = body.indexOf(marker, headersEnd + 4);
    while (next >= 0) {
      const suffix = body.toString(
        "latin1",
        next + marker.length,
        next + marker.length + 2,
      );
      if (suffix === "\r\n" || suffix === "--") break;
      next = body.indexOf(marker, next + marker.length);
    }
    if (next < 0) throw new Error("multipart capture: missing part boundary");
    at = next + marker.length;
  }
  if (body.toString("latin1", at, at + 2) !== "--")
    throw new Error("multipart capture: missing closing boundary");
  return mime;
}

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
  const wire =
    body instanceof ReadableStream && type.startsWith("multipart/form-data")
      ? Buffer.from(await new Response(body).arrayBuffer())
      : undefined;
  const form = wire
    ? await new Response(wire, { headers: { "content-type": type } }).formData()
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
  const mediaType = wire ? wireFileType(wire, type) : file.type;
  if (mediaType === undefined)
    throw new Error("multipart capture: missing file Content-Type");
  return {
    fileName: file.name,
    mediaType,
    bytes: Buffer.from(await file.arrayBuffer()),
    fields,
  };
}

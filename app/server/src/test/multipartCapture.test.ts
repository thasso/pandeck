import { expect, test } from "vitest";
import { captureMultipart } from "./multipartCapture.ts";

test("captures the file's literal wire MIME after a text field", async () => {
  const mime = "Text/Plain; X-Label=Original";
  const bytes = Buffer.from([0, 0xff, 0x0d, 0x0a]);
  const body = Buffer.concat([
    Buffer.from(
      '--fixture\r\nContent-Disposition: form-data; name="note"\r\n\r\n' +
        "Content-Type: not/the-file\r\n" +
        '--fixture\r\nContent-Disposition: form-data; name="file"; filename="proof.bin"\r\n' +
        `Content-Type: ${mime}\r\n\r\n`,
    ),
    bytes,
    Buffer.from("\r\n--fixture--\r\n"),
  ]);
  await expect(
    captureMultipart({
      headers: { "content-type": 'multipart/form-data; boundary="fixture"' },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        },
      }),
    }),
  ).resolves.toStrictEqual({
    fileName: "proof.bin",
    mediaType: mime,
    bytes,
    fields: [["note", "Content-Type: not/the-file"]],
  });
});

// Standalone child entry, not a Vitest test file. Bun's ungated parser can
// throw outside the request callback; that must fail the parent test only.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  answers,
  closePipelineFixture,
  get,
  rig,
  until,
} from "./modelPipelineFixture.ts";

try {
  const r = await rig({ gate: false });
  const c = await r.dial();
  c.socket.write(get("/1") + get("/2"));
  process.stdout.write("ungated requests written\n");
  await until(() => answers(c.got()).length === 2);
  assert.equal(r.seen[1]!.overlapped, true);
  writeFileSync(
    process.argv[2]!,
    JSON.stringify(r.seen.map(({ url, overlapped }) => [url, overlapped])),
    { flag: "wx" },
  );
} finally {
  closePipelineFixture();
}
process.stdout.write("ungated assertions passed\n");

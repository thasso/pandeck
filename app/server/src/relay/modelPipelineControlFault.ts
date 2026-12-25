// Standalone child entry for the containment gate's negative controls.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";

const [, , , fault, ran] = process.argv;
assert.ok(ran);
writeFileSync(ran, `${fault} ${process.pid}\n`, { flag: "wx" });
switch (fault) {
  case "assertion":
    assert.fail("forced child assertion");
    break;
  case "no-op":
    // Both stdout receipts alone look like success. No requests were made.
    process.stdout.write(
      "ungated requests written\nungated assertions passed\n",
    );
    break;
  case "crash":
    process.kill(process.pid, "SIGKILL");
    break;
  case "timeout":
    setInterval(() => {}, 1_000);
    break;
  default:
    assert.fail("unknown child fault");
}

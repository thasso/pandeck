import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { clearTimeout, setTimeout } from "node:timers";
import {
  brokerExecFile,
  brokerPipedChild,
  pipedSpawnBrokerReady,
} from "../app/server/src/spawnBroker.ts";

// Standalone and bundled by the install check. No app boot or harness import.
export async function checkPipedBroker() {
  const file = realpathSync(process.execPath);
  const root = mkdtempSync(join(realpathSync(tmpdir()), "bun-piped-probe-"));
  const fixture = join(root, "peer.cjs");
  const children = [];
  const markers = new Set(["echo", "hold"]);
  const gone = (pid) => {
    try {
      process.kill(-pid, 0);
      return false;
    } catch (error) {
      if (error.code === "ESRCH") return true;
      throw error;
    }
  };
  const stop = () => {
    for (const child of children) child.kill("SIGKILL");
  };
  const cleanupMarkers = () => {
    // Only fresh groups created in this private directory produce these receipts.
    for (const name of markers) {
      try {
        const pid = Number(readFileSync(join(root, name), "utf8"));
        if (Number.isSafeInteger(pid) && pid > 1 && !gone(pid))
          process.kill(-pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
      }
    }
  };
  const abort = new globalThis.AbortController();
  const timer = setTimeout(() => {
    abort.abort();
    stop();
  }, 12_000);
  try {
    writeFileSync(
      fixture,
      String.raw`
const fs = require('node:fs');
const name = process.argv[2];
if (name === 'hold') {
  process.on('SIGTERM', () => process.stderr.write('TERM\n'));
  setInterval(() => {}, 1_000);
} else {
  process.stdin.pipe(process.stdout);
}
fs.writeFileSync(name, String(process.pid), { flag: 'wx' });
process.stderr.write(JSON.stringify({ pid: process.pid, parent: process.ppid,
  cwd: process.cwd(), env: Object.keys(process.env), home: process.env.HOME }) + '\n');
`,
    );
    const spec = (name) => ({
      file,
      args: [fixture, name],
      cwd: root,
      home: root,
    });
    if (process.env.ASSISTANT_SPAWN_BROKER === "0") {
      assert.equal(await pipedSpawnBrokerReady(), false);
      assert.throws(() => brokerPipedChild(spec("echo")), /broker unavailable/);
      const ordinary = await brokerExecFile({
        ...spec("echo"),
        args: ["-e", "process.stdout.write(String(process.ppid))"],
        env: { HOME: root },
        maxBuffer: 128,
        encoding: "utf8",
        signal: abort.signal,
      });
      assert.equal(ordinary.error, null);
      assert.equal(ordinary.stdout, String(process.pid));
      assert.throws(() => readFileSync(join(root, "echo")), { code: "ENOENT" });
      return;
    }

    assert.equal(await pipedSpawnBrokerReady(), true);
    const ordinary = await brokerExecFile({
      ...spec("echo"),
      args: ["-e", "process.stdout.write(String(process.ppid))"],
      env: { HOME: root },
      maxBuffer: 128,
      encoding: "utf8",
      signal: abort.signal,
    });
    assert.equal(ordinary.error, null);
    const broker = Number(ordinary.stdout);
    assert.ok(broker > 1 && broker !== process.pid);
    function start(name) {
      const child = brokerPipedChild(spec(name));
      children.push(child);
      const lines = createInterface({ input: child.stderr });
      return {
        child,
        hello: once(lines, "line", { signal: abort.signal }),
      };
    }
    function observe(hello, name) {
      const value = JSON.parse(hello[0]);
      assert.ok(value.pid > 1 && value.pid !== broker);
      assert.equal(value.pid, Number(readFileSync(join(root, name), "utf8")));
      assert.deepEqual(value, {
        pid: value.pid,
        parent: broker,
        cwd: root,
        env: ["HOME"],
        home: root,
      });
      assert.equal(gone(value.pid), false);
      return value.pid;
    }
    const echo = start("echo");
    const parts = [];
    let total = 0;
    echo.child.stdout.on("data", (part) => {
      parts.push(part);
      total += part.length;
    });
    const drained = finished(echo.child.stdout, {
      signal: abort.signal,
      cleanup: true,
    });
    void drained.catch(() => undefined);
    const echoPid = observe(await echo.hello, "echo");
    const write = (bytes) =>
      new Promise((resolve, reject) => {
        echo.child.stdin.write(bytes, (error) =>
          error ? reject(error) : resolve(),
        );
      });
    const check = async (data, split) => {
      const expected = total + data.length;
      const before = parts.length;
      const answer = new Promise((resolve) => {
        echo.child.stdout.on("data", function accept() {
          if (total < expected) return;
          echo.child.stdout.off("data", accept);
          resolve();
        });
      });
      // Await both the write callback and the answer without ending stdin.
      await Promise.race([
        Promise.all([
          answer,
          (async () => {
            await write(data.subarray(0, split));
            await write(data.subarray(split));
          })(),
        ]),
        drained.then(() => {
          throw new Error("Echo stopped before its answer");
        }),
      ]);
      assert.ok(
        Buffer.concat(parts.slice(before)).equals(data),
        "Echo bytes changed",
      );
    };
    await check(Buffer.from("spr🪶"), 4);
    const big = Buffer.alloc(4 * 1024 * 1024 + 1);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    big[big.length - 1] = 10;
    await check(big, 257);

    const hold = start("hold");
    hold.child.stdout.resume();
    const holdPid = observe(await hold.hello, "hold");
    hold.child.kill("SIGTERM");
    assert.deepEqual(await hold.child.done, {
      quiet: true,
      failed: true,
      code: null,
      signal: "SIGKILL",
    });
    assert.equal(gone(holdPid), true);
    markers.delete("hold");
    await check(Buffer.from("after sibling cancellation"), 7);
    echo.child.stdin.end();
    await drained;
    assert.deepEqual(await echo.child.done, {
      quiet: true,
      failed: false,
      code: 0,
      signal: null,
    });
    assert.equal(gone(echoPid), true);
    markers.delete("echo");
  } finally {
    stop();
    await Promise.all(children.map((child) => child.done));
    clearTimeout(timer);
    try {
      cleanupMarkers();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  }
}

// Only raw Bun test children preload this. The bundle aliases the same shim at build time.
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Load = (source: { path: string }) => { contents: string; loader: "ts" };
const bun = (
  globalThis as typeof globalThis & {
    Bun?: {
      Transpiler: new (options: { loader: "ts" }) => {
        scanImports(source: string): Array<{ path: string; kind: string }>;
      };
      plugin(options: {
        name: string;
        setup(build: {
          onLoad(options: { filter: RegExp }, load: Load): void;
        }): void;
      }): void;
    };
  }
).Bun;
if (!process.versions.bun || !bun) throw new Error("Expected a Bun test child");

const src = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const sqliteModules = new Set(
  ["db/index.ts", "db/sessionSnapshotRead.ts", "taskOverhead.ts"].map((file) =>
    resolve(src, file),
  ),
);
// Runtime onLoad requires a result for every match, unlike esbuild's hook.
const filter = new RegExp(
  `^(?:${[...sqliteModules].map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`,
);
const shim = fileURLToPath(
  new URL("../../../../scripts/bun-shims/node-sqlite.mjs", import.meta.url),
);
const transpiler = new bun.Transpiler({ loader: "ts" });

// Bun 1.4.2 resolves its builtin before onResolve can alias it. Rewrite only
// the checked first-party import sites, leaving dependencies and test code alone.
bun.plugin({
  name: "server-source-test-sqlite",
  setup(build) {
    build.onLoad({ filter }, ({ path }) => {
      if (!sqliteModules.has(path) || realpathSync(path) !== path)
        throw new Error(`Refusing symlinked server SQLite source: ${path}`);
      const source = readFileSync(path, "utf8");
      const imports = transpiler
        .scanImports(source)
        .filter((entry) => entry.path === "node:sqlite");
      const declaration = /^import \{ DatabaseSync \} from "node:sqlite";$/m;
      if (
        imports.length !== 1 ||
        imports[0]?.kind !== "import-statement" ||
        source.match(/["'`]node:sqlite["'`]/g)?.length !== 1 ||
        !declaration.test(source)
      ) {
        throw new Error(
          `Unexpected server SQLite import in test child: ${path}`,
        );
      }
      return {
        contents: source.replace(
          declaration,
          () => `import { DatabaseSync } from ${JSON.stringify(shim)};`,
        ),
        loader: "ts",
      };
    });
  },
});

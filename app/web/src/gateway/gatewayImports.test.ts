/**
 * The gateway page stays token-free and small (Task-1402 B2): `src/gateway/`
 * imports B1's login view, `ui/`, a few `common/` leaves, the fetch-state
 * hook, the shared gateway wire model, the import-free OpenAI-compatible
 * endpoint rules (Task-1617: the same early checks Settings makes) and its
 * own modules; never
 * `serverOrigin`, `useAssistant`, `useAccountLogin` or Pandeck's dialog host.
 *
 * Dynamic imports: only the literal local form `import("./Name.tsx")`, to a
 * module in this directory that the static rules admit. The page lazy-loads
 * its integration sections that way to keep every chunk under the 500 kB
 * budget (Task-1573). Any other dynamic import fails: a variable, a template,
 * another directory, a package, or whitespace or a comment between `import`
 * and its parenthesis. The check reads raw source text, so a dynamic import
 * inside a comment fails too.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const DIR = new URL("./", import.meta.url);

const ALLOWED = [
  /^react$/,
  /^react-dom\/client$/,
  /^lucide-react$/,
  /^@assistant\/shared\/gatewayUi$/,
  /^@assistant\/shared\/openAiCompatibleValidation$/,
  /^\.\/[A-Za-z]+\.tsx?$/,
  /^\.\.\/components\/AccountLoginDialogView\.tsx$/,
  /^\.\.\/components\/ui\/[a-z-]+\.tsx$/,
  /^\.\.\/components\/common\/(?:load|dialogs|OverflowMenu|ProviderMark|LinkButton|CopyableText)\.tsx$/,
  /^\.\.\/hooks\/useFetchState\.ts$/,
  /^\.\.\/lib\/loadState\.ts$/,
  /^\.\.\/index\.css$/,
  // Emitted as a file (`assetsInlineLimit: 0`), never inlined past the CSP.
  /^\.\.\/\.\.\/public\/icon\.svg$/,
];

/**
 * Any dynamic import: `import`, then any mix of whitespace, block comments
 * and line comments, then `(`.
 */
const ANY_DYNAMIC_IMPORT =
  /\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*\(/g;
/** The one admitted form: a literal `./Name.tsx` in this directory. */
const LOCAL_LAZY_IMPORT = /\bimport\("(\.\/[A-Za-z]+\.tsx)"\)/g;

/** Every dynamic import in `source` that is not an admitted lazy import. */
function dynamicImportOffences(
  file: string,
  source: string,
  exists: (specifier: string) => boolean,
): string[] {
  const offending: string[] = [];
  const all = [...source.matchAll(ANY_DYNAMIC_IMPORT)].map((m) => m.index);
  const admitted = new Set<number>();
  for (const match of source.matchAll(LOCAL_LAZY_IMPORT)) {
    const from = match[1]!;
    if (!ALLOWED.some((rule) => rule.test(from)) || !exists(from))
      offending.push(`${file}: import("${from}")`);
    else admitted.add(match.index);
  }
  for (const at of all)
    if (!admitted.has(at))
      offending.push(`${file}: ${source.slice(at, at + 40).split("\n")[0]}`);
  return offending;
}

test("dynamic imports: only a literal local ./Name.tsx that exists passes", () => {
  const exists = (from: string) => from === "./GatewaySlack.tsx";
  expect(
    dynamicImportOffences(
      "ok.tsx",
      'lazy(() => import("./GatewaySlack.tsx"))',
      exists,
    ),
  ).toEqual([]);
  for (const bad of [
    "import(name)",
    "import(`./GatewaySlack.tsx`)",
    "import('./GatewaySlack.tsx')",
    'import ("./GatewaySlack.tsx")',
    'import(\n  "./GatewaySlack.tsx"\n)',
    'import("./GatewaySlack.tsx" + "")',
    'import("./Missing.tsx")',
    'import("./navigate.ts")',
    'import("./sub/GatewaySlack.tsx")',
    'import("../lib/serverOrigin.ts")',
    'import("../components/ui/button.tsx")',
    'import("react")',
    "// import(x) in a comment",
    'import/*c*/("../lib/serverOrigin.ts")',
    "import/**/(name)",
    'import/**/("./GatewaySlack.tsx")',
    'import /* a */ /* b */ ("./GatewaySlack.tsx")',
    'import// line\n("../lib/serverOrigin.ts")',
    "import/*\n multi\n line\n*/(name)",
  ])
    expect(dynamicImportOffences("bad.tsx", bad, exists), bad).not.toEqual([]);
});

test("src/gateway imports only what the gateway bundle may carry", () => {
  const files = readdirSync(DIR).filter(
    (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name),
  );
  expect(files.length).toBeGreaterThan(0);
  const offending: string[] = [];
  for (const file of files) {
    const source = readFileSync(new URL(file, DIR), "utf8");
    offending.push(
      ...dynamicImportOffences(file, source, (from) =>
        existsSync(new URL(from, DIR)),
      ),
    );
    for (const match of source.matchAll(
      /^import\s+(type\s+)?(?:[^;]*?from\s+)?"([^"]+)";/gms,
    )) {
      const typeOnly = match[1] !== undefined;
      const from = match[2]!;
      // Types from the shared package are erased; values never come from it.
      if (typeOnly && from === "@assistant/shared") continue;
      if (!ALLOWED.some((rule) => rule.test(from)))
        offending.push(`${file}: ${from}`);
    }
    // Code only: the modules' comments may name what they avoid.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    for (const banned of [
      "serverOrigin",
      "useAssistant",
      "useAccountLogin",
      "AccountLoginDialog.tsx",
    ])
      if (code.includes(banned)) offending.push(`${file}: ${banned}`);
  }
  expect(offending).toEqual([]);
});

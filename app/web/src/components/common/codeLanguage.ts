/** File extension and language alias lookup, without loading Shiki. */
const LANGUAGE_ALIASES: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  py: "python",
  rb: "ruby",
  rs: "rust",
  kt: "kotlin",
  cs: "csharp",
  "c#": "csharp",
  h: "c",
  cc: "cpp",
  cxx: "cpp",
  "c++": "cpp",
  md: "markdown",
  yml: "yaml",
  txt: "plaintext",
  text: "plaintext",
  plain: "plaintext",
};

const EXTENSION_LANGUAGE: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  cs: "csharp",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  xml: "xml",
  md: "markdown",
  markdown: "markdown",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "ini",
  sql: "sql",
  php: "php",
  diff: "diff",
  txt: "plaintext",
};

/** Normalize a user/file-provided language id to the id Shiki uses. */
export function resolveHighlighterLanguage(
  language?: string,
): string | undefined {
  const normalized = language
    ?.trim()
    .replace(/^language-/, "")
    .replace(/^\./, "")
    .toLowerCase();
  if (!normalized) return undefined;
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

/** The Shiki language id for a filename's extension, or `undefined`. */
export function languageFromFilename(filename?: string): string | undefined {
  if (!filename) return undefined;
  const ext = filename.split(".").pop();
  return resolveHighlighterLanguage(
    ext ? (EXTENSION_LANGUAGE[ext.toLowerCase()] ?? ext) : undefined,
  );
}

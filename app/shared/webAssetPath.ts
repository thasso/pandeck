/** Main Vite build's flat `assets/[name]-[hash]` JS and CSS filenames. */
export function isCompressibleWebAsset(pathname: string): boolean {
  return /^\/assets\/[^/]+-[\w-]{8}\.(?:js|css)$/.test(pathname);
}

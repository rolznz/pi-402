/**
 * Bundle the extension into a single self-contained ESM file at dist/index.js.
 *
 * Why bundle: when this package is installed (npm or git), node_modules is NOT
 * shipped. Inlining the runtime deps (@getalby/*) makes dist/index.js work out of
 * the box with no install step. pi loads it via the `pi.extensions` manifest.
 *
 * Node built-ins stay external (resolved by node at runtime). The pi types package
 * is type-only (erased) and is marked external for safety. A createRequire banner
 * lets any bundled CJS dep that calls require() work under ESM.
 */
import * as esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["@earendil-works/*"],
  banner: {
    js: "import { createRequire as __pi402cr } from 'module'; const require = __pi402cr(import.meta.url);",
  },
  logLevel: "info",
});

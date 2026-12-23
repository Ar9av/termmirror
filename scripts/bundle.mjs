// Folds everything that is plain JavaScript into the one file that ships, so installing
// termmirror brings in node-pty and playwright-core and nothing else, and starting it reads
// one file rather than a few hundred.
import { build } from "esbuild";
import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";

await build({
  entryPoints: ["dist/src/index.js"],
  outfile: "dist/src/index.js",
  allowOverwrite: true,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // Native or huge: resolved from node_modules, on first use. The last two are ws's optional extras.
  external: ["node-pty", "playwright-core", "bufferutil", "utf-8-validate"],
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: "eof",
  // The CommonJS packages inside still call require() for node's own modules.
  banner: { js: 'import{createRequire as __createRequire}from"node:module";const require=__createRequire(import.meta.url);' },
});

const require = createRequire(import.meta.url);
copyFileSync(require.resolve("@xterm/xterm/lib/xterm.js"), "public/xterm.js");
copyFileSync(require.resolve("@xterm/xterm/css/xterm.css"), "public/xterm.css");

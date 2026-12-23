// Folds everything that is plain JavaScript into the one file that ships, so installing
// termmirror brings in node-pty and playwright-core and nothing else, and starting it reads
// one file rather than a few hundred.
import { build } from "esbuild";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const { metafile } = await build({
  metafile: true,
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

// Those packages' licenses ask for their notices to travel with the code.
const dirs = Object.keys(metafile.inputs).map((f) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(f)?.[0]);
const notices = [...new Set([...dirs, "node_modules/@xterm/xterm"])].filter(Boolean).sort().map((dir) => {
  const { name, version, license } = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
  // @xterm/headless comes from the same repository as @xterm/xterm but leaves the file out.
  if (name === "@xterm/headless") dir = "node_modules/@xterm/xterm";
  const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  if (!file) throw new Error(`${name} is bundled but has no license file to include`);
  return `${name} ${version} (${license})\n\n${readFileSync(`${dir}/${file}`, "utf8").trim()}\n`;
});
writeFileSync("dist/THIRD-PARTY-LICENSES.txt", notices.join(`\n${"-".repeat(72)}\n\n`));

import { build } from "esbuild";
import { copyFile } from "node:fs/promises";
await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "iife",
  target: "es2022",
  outfile: "dist/index.js",
});
await copyFile("manifest.json", "dist/manifest.json");
await copyFile("src/style.css", "dist/style.css");

import { readFile } from "node:fs/promises";
import { build } from "vite";

const filename = "gui-experimental.cjs";
const result = await build({ build: { write: false } });
const files = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output);
const file = files[0];
if (files.length !== 1 || file?.type !== "chunk" || file.fileName !== filename) {
  throw new Error(`The Desktop build must emit exactly one ${filename}.`);
}
if ((await readFile(new URL(`../dist/${filename}`, import.meta.url), "utf8")) !== file.code) {
  throw new Error(`The checked-in ${filename} is stale. Run npm run build:gui.`);
}
console.log(`Verified ${filename} matches the source build.`);

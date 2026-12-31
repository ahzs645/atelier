// Rebuild with WABT 1.0.39 on PATH. Keep the tiny SIMD kernel in the worker
// bundle so there is no second worker fetch, MIME requirement or URL rewrite.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

const scratch = mkdtempSync(join(tmpdir(), "nedo-dense-"));
let bytes;
try {
  const file = join(scratch, "dense.wasm");
  execFileSync("wat2wasm", [fileURLToPath(new URL("dense.wat", import.meta.url)), "-o", file]);
  bytes = readFileSync(file);
  if (!globalThis.WebAssembly.validate(bytes)) throw new Error("Invalid SIMD module");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
const lines = [];
for (let i = 0; i < bytes.length; i += 20) lines.push("  " + [...bytes.subarray(i, i + 20)].join(", ") + ",");
const text = [
  "// SPDX-License-Identifier: Apache-2.0",
  "// Generated from tools/nedo-reference/dense.wat with node tools/nedo-reference/pack-dense.mjs.",
  "export const denseBytes = new Uint8Array([", ...lines, "]);", "",
].join("\n");
writeFileSync(new URL("../../packages/sim-nedo/src/dense-bytes.ts", import.meta.url), text);

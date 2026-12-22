// Build step: copy IW's svg + png wasm packages and fonts into dist/iw so the published package is
// self-contained (src/iw/node.ts loads from dist/iw; the linked IW package is a dev dependency only).
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const web = join(root, "node_modules/@ianwijma/instant-wireframe/web");
const out = join(root, "dist/iw");

if (!existsSync(web)) {
  console.error(`copy-iw: IW is not installed at ${web} (run pnpm install)`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
for (const kind of ["svg", "png"]) {
  rmSync(join(out, kind), { recursive: true, force: true });
  mkdirSync(join(out, kind), { recursive: true });
  for (const f of ["wf_wasm.js", "wf_wasm_bg.wasm"]) cpSync(join(web, "pkg", kind, f), join(out, kind, f));
}
rmSync(join(out, "fonts"), { recursive: true, force: true });
cpSync(join(web, "fonts"), join(out, "fonts"), { recursive: true });
// the Funnel guard is plain JS (tsc does not emit it): it sits next to the compiled share code
mkdirSync(join(root, "dist/server"), { recursive: true });
cpSync(join(root, "src/server/funnel-guard.mjs"), join(root, "dist/server/funnel-guard.mjs"));
console.log("copy-iw: dist/iw ready");

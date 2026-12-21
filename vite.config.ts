import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const IW_WEB = resolve(here, "node_modules/@ianwijma/instant-wireframe/web");

// Families the IW svg build names in font-family (see IW wf-loader.js and render_svg output).
const FONTS: [family: string, file: string, weight: number][] = [
  ["Liberation Sans", "LiberationSans-Regular.ttf", 400],
  ["Liberation Sans", "LiberationSans-Bold.ttf", 700],
  ["Patrick Hand", "PatrickHand-Regular.ttf", 400],
  ["Share Tech Mono", "ShareTechMono-Regular.ttf", 400],
  ["Indie Flower", "IndieFlower-Regular.ttf", 400],
  ["Kalam", "Kalam-Regular.ttf", 400],
  ["Permanent Marker", "PermanentMarker-Regular.ttf", 400],
];
const FONTS_CSS = FONTS.map(
  ([family, file, weight]) =>
    `@font-face{font-family:"${family}";font-weight:${weight};font-display:swap;src:url(/iw/fonts/${file}) format("truetype");}`,
).join("\n");

// Files served under /iw/: svg WASM package and fonts. Same paths in dev and in dist/web.
const IW_FILES = [
  "pkg/svg/wf_wasm.js",
  "pkg/svg/wf_wasm_bg.wasm",
  ...FONTS.map(([, file]) => `fonts/${file}`),
];
const TYPES: Record<string, string> = {
  js: "text/javascript",
  wasm: "application/wasm",
  ttf: "font/ttf",
  css: "text/css",
};

function iwAssets(): Plugin {
  return {
    name: "cw-iw-assets",
    transformIndexHtml: {
      order: "post",
      handler: () => [
        { tag: "link", attrs: { rel: "stylesheet", href: "/iw/fonts.css" }, injectTo: "head" },
      ],
    },
    configureServer(server) {
      server.middlewares.use("/iw", (req, res, next) => {
        const path = (req.url ?? "").split("?")[0]?.replace(/^\//, "") ?? "";
        const ext = path.split(".").pop() ?? "";
        if (path === "fonts.css") {
          res.setHeader("content-type", TYPES.css!);
          res.end(FONTS_CSS);
        } else if (IW_FILES.includes(path)) {
          res.setHeader("content-type", TYPES[ext] ?? "application/octet-stream");
          res.end(readFileSync(resolve(IW_WEB, path)));
        } else next();
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "iw/fonts.css", source: FONTS_CSS });
      for (const file of IW_FILES) {
        this.emitFile({ type: "asset", fileName: `iw/${file}`, source: readFileSync(resolve(IW_WEB, file)) });
      }
    },
  };
}

export default defineConfig({
  root: "web",
  publicDir: false,
  plugins: [react(), iwAssets()],
  resolve: {
    // src/model/ids.ts uses node:crypto; the browser gets a small shim.
    alias: { "node:crypto": resolve(here, "web/src/shims/crypto.ts") },
  },
  build: {
    outDir: resolve(here, "dist/web"),
    emptyOutDir: true,
  },
});

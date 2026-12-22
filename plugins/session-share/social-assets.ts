import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

const runtimeRequire = createRequire(import.meta.url);
let wasmReady: Promise<void> | undefined;

function pluginAssetUrl(filename: string): URL {
  const directory = new URL(".", import.meta.url);
  const path = new URL(`${directory.pathname.endsWith("/dist/") ? "../" : "./"}assets/${filename}`, import.meta.url);
  if (!existsSync(path)) throw new Error(`Session Share asset is missing: ${filename}`);
  return path;
}

export const favicon = readFileSync(pluginAssetUrl("favicon-32x32.png"));
export const darkFavicon = readFileSync(
  pluginAssetUrl("favicon-32x32-dark.png"),
);
const interFont = readFileSync(pluginAssetUrl("inter.roman.var.ttf"));

// The preview image is public: link unfurlers fetch it without the access
// code. It must not name the project, thread, or owner.
export function renderOpenGraphSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="#09090b"/>
  <text x="150" y="300" fill="#e4e4e7" font-family="Inter, ui-sans-serif, system-ui, sans-serif" font-size="66" font-weight="600" letter-spacing="-1.5">Shared session</text>
  <text x="150" y="366" fill="#a1a1aa" font-family="Inter, ui-sans-serif, system-ui, sans-serif" font-size="28" font-weight="400">Private link. An access code is required.</text>
</svg>`;
}

export async function renderOpenGraphImage(): Promise<Buffer> {
  await (wasmReady ??= initWasm(readFileSync(runtimeRequire.resolve("@resvg/resvg-wasm/index_bg.wasm"))));
  const renderer = new Resvg(renderOpenGraphSvg(), {
    font: {
      defaultFontFamily: "Inter",
      fontBuffers: [interFont],
    },
  });
  try {
    const image = renderer.render();
    try {
      return Buffer.from(image.asPng());
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
}

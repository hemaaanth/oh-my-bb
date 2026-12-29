import { existsSync, readFileSync } from "node:fs";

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

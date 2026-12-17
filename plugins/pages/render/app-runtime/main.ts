// Bundles React 19 and react-dom/client into app/apps/reactSandbox.generated.ts
// so sandboxed TSX apps run inside zero-network srcdoc iframes with no CDN loads.
import * as React from "react";
import { createRoot } from "react-dom/client";
import * as jsxRuntime from "react/jsx-runtime";

(globalThis as Record<string, unknown>).__bbReactRuntime = Object.freeze({
  React,
  createRoot,
  jsxRuntime,
});

// Builds self-contained sandboxed HTML snippets for compiled React TSX apps.
// Keep this separate from tsxTransform.ts so the chunk stays lazily loaded in chat/pages.
import { compileTsx } from "./tsxTransform.js";
import { REACT_SANDBOX_JS } from "./reactSandbox.generated.js";

export type TsxDocumentResult =
  | { readonly ok: true; readonly html: string; readonly title: string }
  | { readonly ok: false; readonly error: string; readonly line?: number; readonly column?: number };

const escapeTitle = (text: string) =>
  text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

/** Escapes `</script` so inline `<script>` payloads cannot terminate prematurely. */
export const escapeInlineScript = (code: string): string =>
  code.replace(/<\/(script)/giu, "<\\/$1");

/**
 * Compiles TSX and wraps it in a standalone HTML fragment with the MIT React 19
 * runtime, an ErrorBoundary, and `genui` / `bbPages` bridge helpers.
 */
export function buildTsxAppHtml(source: string, titleHint?: string): TsxDocumentResult {
  const compiled = compileTsx(source);
  if (!compiled.ok) return compiled;

  const title = titleHint?.trim() || compiled.title;
  const escapedRuntime = escapeInlineScript(REACT_SANDBOX_JS);
  const escapedAppJs = escapeInlineScript(compiled.js);

  const html = [
    `<title>${escapeTitle(title)}</title>`,
    `<div id="root"></div>`,
    `<script>${escapedRuntime}</script>`,
    `<script>(function(){`,
    `var rt=globalThis.__bbReactRuntime;`,
    `if(!rt){throw new Error("React sandbox runtime failed to initialize.");}`,
    `var React=rt.React;`,
    `var mods={`,
    `"react":Object.assign({__esModule:true,default:React},React),`,
    `"react/jsx-runtime":Object.assign({__esModule:true,default:rt.jsxRuntime},rt.jsxRuntime),`,
    `"react/jsx-dev-runtime":Object.assign({__esModule:true,default:rt.jsxRuntime},rt.jsxRuntime),`,
    `"react-dom":{__esModule:true,createRoot:rt.createRoot,default:{createRoot:rt.createRoot}},`,
    `"react-dom/client":{__esModule:true,createRoot:rt.createRoot,default:{createRoot:rt.createRoot}}`,
    `};`,
    `function require(id){if(Object.prototype.hasOwnProperty.call(mods,id))return mods[id];throw new Error("Unsupported module in React sandbox: "+id);}`,
    `var exports={};var module={exports:exports};`,
    `var useState=React.useState,useEffect=React.useEffect,useMemo=React.useMemo,useCallback=React.useCallback,useRef=React.useRef,useReducer=React.useReducer,useId=React.useId,Fragment=React.Fragment;`,
    escapedAppJs,
    `;if(!module.exports.default&&typeof App==="function"){module.exports.default=App;}`,
    `var Root=typeof module.exports==="function"?module.exports:module.exports.default;`,
    `if(typeof Root!=="function"){throw new Error("React TSX app must export a default component or define function App().");}`,
    `function ErrorBoundary(props){React.Component.call(this,props);this.state={error:null};}`,
    `ErrorBoundary.prototype=Object.create(React.Component.prototype);`,
    `ErrorBoundary.prototype.constructor=ErrorBoundary;`,
    `ErrorBoundary.getDerivedStateFromError=function(error){return{error:error};};`,
    `ErrorBoundary.prototype.componentDidCatch=function(error){`,
    `var msg=String(error&&error.message?error.message:error);`,
    `if(window.parent&&window.parent!==window){try{window.parent.postMessage({source:"genui-app",type:"error",message:msg},"*");}catch(e){}}`,
    `};`,
    `ErrorBoundary.prototype.render=function(){`,
    `if(this.state.error){var msg=String(this.state.error&&this.state.error.message?this.state.error.message:this.state.error);return React.createElement("div",{role:"alert",style:{padding:"12px",borderRadius:"6px",border:"1px solid var(--destructive)",color:"var(--destructive)",fontSize:"13px"}},"React render error: "+msg);}`,
    `return this.props.children;`,
    `};`,
    `rt.createRoot(document.getElementById("root")).render(React.createElement(ErrorBoundary,null,React.createElement(Root)));`,
    `})();</script>`,
  ].join("\n");

  return { ok: true, html, title };
}

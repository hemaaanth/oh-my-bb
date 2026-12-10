import { createContext, useContext, useState } from "react";
import { useHost } from "./host.js";
import { focusRing } from "./kit.js";
import { sameCaption, sourceCaption, sourceFileLabel, type SourceCaption } from "./source.js";
import type { ComponentProvenance } from "./provenance.js";

export const SourceContext = createContext<SourceCaption | null>(null);
const link = `cursor-pointer rounded-sm underline-offset-2 hover:text-foreground hover:underline ${focusRing}`;

function formatValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  try {
    const text = JSON.stringify(value);
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  } catch {
    return String(value);
  }
}

export function SourceLine({ props, provenance }: { props: object; provenance?: ComponentProvenance | null }) {
  const record = props as Record<string, unknown>;
  const suppressed = typeof record.source === "string" && record.source.trim() === "";
  const caption = sourceCaption(record, provenance?.filePaths);
  const grouped = useContext(SourceContext);
  const host = useHost();
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const showCaption = Boolean(caption && !sameCaption(caption, grouped));
  const showTrace = Boolean(!suppressed && provenance?.hasDetails && !(caption && sameCaption(caption, grouped)));
  if (!showCaption && !showTrace) return null;

  const openFile = async (path: string) => {
    setError(null);
    try {
      if (!await host.openFile?.(path)) setError(`Could not open ${sourceFileLabel(path)}.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message : `Could not open ${sourceFileLabel(path)}.`); }
  };

  return <div className="min-w-0 text-[11px] leading-4 text-muted-foreground [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
      {showCaption && caption ? (
        <p className="m-0">Source: {caption.kind === "text" ? caption.text : caption.kind === "url" ? <a href={caption.url.href} title={caption.url.href} className={link} onClick={(event) => { event.preventDefault(); host.openUrl(caption.url.href); }}>{caption.label}</a> : caption.paths.map((path, index) => <span key={path}>{index ? ", " : null}{host.openFile ? <button type="button" className={`${link} font-mono`} title={`Open ${path}`} onClick={() => void openFile(path)}>{sourceFileLabel(path)}</button> : <span title={path}>{sourceFileLabel(path)}</span>}</span>)}</p>
      ) : null}
      {showTrace && provenance ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
          className={`${link} text-muted-foreground`}
        >
          {open ? "Hide provenance" : "Provenance"}
        </button>
      ) : null}
    </div>
    {open && provenance ? (
      <div role="region" aria-label="Data provenance" className="mt-1.5 flex flex-col gap-1 rounded-md border border-border-hairline bg-muted/40 px-2.5 py-2 text-[11px] leading-4">
        {provenance.queries.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">Queries</span>
            {provenance.queries.map((query) => (
              <div key={query.id} className="flex flex-wrap items-baseline gap-x-1.5 font-mono">
                <span className="text-foreground">{query.id}</span>
                <span>=</span>
                <span>Query({JSON.stringify(query.toolName)}{query.args && typeof query.args === "object" && Object.keys(query.args as Record<string, unknown>).length > 0 ? `, ${formatValue(query.args)}` : ""})</span>
                {query.filePath && host.openFile ? (
                  <button type="button" className={`${link} font-sans`} onClick={() => void openFile(query.filePath!)}>Open file</button>
                ) : null}
                {query.loading ? <span className="font-sans text-muted-foreground">(loading)</span> : null}
              </div>
            ))}
          </div>
        ) : null}
        {provenance.formulas.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">Formulas</span>
            {provenance.formulas.map((formula) => (
              <div key={formula.name} className="font-mono text-foreground">{formula.name} = {formula.expr}</div>
            ))}
          </div>
        ) : null}
        {provenance.props.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">Expressions</span>
            {provenance.props.map((item) => (
              <div key={item.prop} className="font-mono"><span className="text-muted-foreground">{item.prop}:</span> <span className="text-foreground">{item.expr}</span></div>
            ))}
          </div>
        ) : null}
        {provenance.state.length > 0 ? (
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-foreground">State</span>
            {provenance.state.map((item) => (
              <div key={item.name} className="font-mono"><span className="text-foreground">{item.name}</span> = {formatValue(item.value)}</div>
            ))}
          </div>
        ) : null}
      </div>
    ) : null}
    {error ? <p role="alert" className="m-0 text-destructive">{error}</p> : null}
  </div>;
}

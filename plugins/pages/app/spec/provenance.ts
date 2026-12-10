import { useRef } from "react";
import type { ElementNode, ProgramSources } from "@openuidev/lang-core";
import { useDataSources, type BindSource, type DataSources } from "@openuidev/react-lang";

export interface ProvenanceQuery {
  readonly id: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly filePath: string | null;
  readonly loading: boolean;
}

export interface ProvenanceFormula {
  readonly name: string;
  readonly expr: string;
}

export interface ProvenanceState {
  readonly name: string;
  readonly value: unknown;
}

export interface ProvenanceProp {
  readonly prop: string;
  readonly expr: string;
}

export interface ComponentProvenance {
  readonly id: string;
  readonly filePaths: readonly string[];
  readonly queries: readonly ProvenanceQuery[];
  readonly formulas: readonly ProvenanceFormula[];
  readonly state: readonly ProvenanceState[];
  readonly props: readonly ProvenanceProp[];
  readonly hasDetails: boolean;
}

/** Extract the component id from OpenUI's bindSource() helper. */
export function bindSourceId(bindSource?: BindSource<any>): string | undefined {
  const attrs = bindSource?.() as Record<string, string> | undefined;
  const id = attrs?.["data-openui-source"];
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** Extract the component id from a parsed or evaluated ElementNode. */
export function elementSourceId(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const element = node as Partial<ElementNode>;
  return element.componentId ?? element.statementId;
}

/** Resolve file paths for a component from lang-core's dataSources() and resolved file query paths. */
export function componentFilePaths(
  programSources: ProgramSources | null,
  resolvedFiles: ReadonlyMap<string, string>,
  id: string | undefined,
): string[] {
  if (!id || !programSources) return [];
  const entry = programSources.components[id];
  if (!entry) return [];
  const paths: string[] = [];
  for (const queryId of entry.queries) {
    const path = resolvedFiles.get(queryId);
    if (path && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

function filePathOf(toolName: string | undefined, args: unknown): string | null {
  if (toolName !== "file" || !args || typeof args !== "object" || Array.isArray(args)) return null;
  const path = (args as { path?: unknown }).path;
  return typeof path === "string" && path !== "" ? path : null;
}

function collectComponentDetails(
  ds: DataSources,
  id: string,
  settled: ReadonlyMap<string, { toolName: string; args: unknown }>,
): ComponentProvenance | null {
  const entry = ds.components[id];
  if (!entry) return null;

  const queryIds = new Set<string>(entry.queries);
  const viaIds = new Set<string>(entry.via);
  const stateIds = new Set<string>(entry.state);
  const propExprs: ProvenanceProp[] = [];
  const visited = new Set<string>([id]);

  const walk = (componentId: string, includeProps: boolean) => {
    const current = ds.components[componentId];
    if (!current) return;
    for (const q of current.queries) queryIds.add(q);
    for (const v of current.via) viaIds.add(v);
    for (const s of current.state) stateIds.add(s);
    for (const [propName, propInfo] of Object.entries(current.props)) {
      if (includeProps && (propInfo.queries.length > 0 || propInfo.via.length > 0 || propInfo.state.length > 0)) {
        propExprs.push({ prop: propName, expr: propInfo.expr });
      }
      for (const childId of propInfo.components) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        walk(childId, false);
      }
    }
  };
  walk(id, true);

  const filePaths: string[] = [];
  const queries: ProvenanceQuery[] = [];
  for (const qId of queryIds) {
    const live = ds.queries[qId];
    const last = settled.get(qId);
    const settledPath = last ? filePathOf(last.toolName, last.args) : null;
    if (settledPath && !filePaths.includes(settledPath)) filePaths.push(settledPath);
    const toolName = live?.toolName ?? last?.toolName;
    if (!toolName) continue;
    const args = live?.loading && last ? last.args : (live?.args ?? last?.args);
    queries.push({
      id: qId,
      toolName,
      args,
      filePath: filePathOf(toolName, args),
      loading: Boolean(live?.loading),
    });
  }

  const formulas: ProvenanceFormula[] = [];
  for (const name of viaIds) {
    const expr = ds.formulas[name];
    if (expr) formulas.push({ name, expr });
  }

  const state: ProvenanceState[] = [];
  for (const name of stateIds) {
    state.push({ name, value: ds.state[name] });
  }

  const hasDetails = queries.length > 0 || formulas.length > 0 || state.length > 0;
  return { id, filePaths, queries, formulas, state, props: propExprs, hasDetails };
}

/**
 * Live provenance for a rendered component, backed by OpenUI's useDataSources().
 * File captions track the last settled Query result so a loading refetch does not
 * flash a new filename before its rows or numbers arrive.
 */
export function useComponentProvenance(id: string | undefined): ComponentProvenance | null {
  const ds = useDataSources();
  const settledRef = useRef<Map<string, { toolName: string; args: unknown }>>(new Map());

  if (ds) {
    for (const key of [...settledRef.current.keys()]) {
      if (!(key in ds.queries)) settledRef.current.delete(key);
    }
    for (const [qId, q] of Object.entries(ds.queries)) {
      if (!q.loading && q.toolName) {
        settledRef.current.set(qId, { toolName: q.toolName, args: q.args });
      }
    }
  }

  if (!ds || !id) return null;
  return collectComponentDetails(ds, id, settledRef.current);
}

/** Compute provenance for multiple child ids (used by Stats to detect a shared source caption). */
export function useComponentsProvenance(ids: readonly (string | undefined)[]): (ComponentProvenance | null)[] {
  const ds = useDataSources();
  const settledRef = useRef<Map<string, { toolName: string; args: unknown }>>(new Map());

  if (ds) {
    for (const key of [...settledRef.current.keys()]) {
      if (!(key in ds.queries)) settledRef.current.delete(key);
    }
    for (const [qId, q] of Object.entries(ds.queries)) {
      if (!q.loading && q.toolName) {
        settledRef.current.set(qId, { toolName: q.toolName, args: q.args });
      }
    }
  }

  return ids.map((id) => (ds && id ? collectComponentDetails(ds, id, settledRef.current) : null));
}

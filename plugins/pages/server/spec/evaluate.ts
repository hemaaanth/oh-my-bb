import { evaluate, type ASTNode, type ElementNode, type EvaluationContext, type ParseResult, type QueryStatementInfo } from "@openuidev/lang-core";
import { mathRuntimeFunctions } from "../../app/spec/math.js";

export type ResolveQuery = (tool: string, args: Record<string, unknown>, id: string) => unknown;

/** Evaluate one deterministic Query/Mutation tool name without evaluating dynamic args. */
export function evalToolName(
  statement: Pick<QueryStatementInfo, "toolAST">,
  queries: ReadonlyMap<string, unknown>,
): string | null {
  const ctx: EvaluationContext = {
    functions: mathRuntimeFunctions,
    getState: () => { throw new Error("Dynamic state."); },
    resolveRef: (name) => {
      if (queries.has(name)) return queries.get(name);
      throw new Error(`Unresolved query ${name}.`);
    },
  };
  try {
    const tool = statement.toolAST ? evaluate(statement.toolAST, ctx) : null;
    return typeof tool === "string" ? tool : null;
  } catch {
    return null;
  }
}

/** Evaluate optional fourth Query() refreshInterval (in seconds) when static. */
export function evalRefreshSeconds(query: Pick<QueryStatementInfo, "refreshAST">): number | null {
  if (!query.refreshAST) return null;
  const ctx: EvaluationContext = {
    functions: mathRuntimeFunctions,
    getState: () => undefined,
    resolveRef: () => undefined,
  };
  try {
    const value = evaluate(query.refreshAST, ctx);
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Evaluate one deterministic Query's tool name and args against already-resolved queries (skipping dynamic $state reads). */
export function evalQueryCall(
  _result: ParseResult,
  query: Pick<QueryStatementInfo, "toolAST" | "argsAST">,
  queries: ReadonlyMap<string, unknown>,
): { tool: string; args: Record<string, unknown> } | null {
  const ctx: EvaluationContext = {
    functions: mathRuntimeFunctions,
    getState: (name) => { throw new Error(`Dynamic state ${name}.`); },
    resolveRef: (name) => {
      if (queries.has(name)) return queries.get(name);
      throw new Error(`Unresolved query ${name}.`);
    },
  };
  try {
    const tool = query.toolAST ? evaluate(query.toolAST, ctx) : null;
    const args = query.argsAST ? evaluate(query.argsAST, ctx) : {};
    if (typeof tool !== "string" || !args || typeof args !== "object" || Array.isArray(args)) return null;
    return { tool, args: args as Record<string, unknown> };
  } catch {
    return null;
  }
}

/** Order query statements by their `waitFor` dependencies; cyclic queries are returned in `cyclic`. */
export function orderQueries(statements: readonly QueryStatementInfo[]): { ordered: QueryStatementInfo[]; cyclic: QueryStatementInfo[] } {
  const byId = new Set(statements.map((q) => q.statementId));
  const pending = [...statements];
  const done = new Set<string>();
  const ordered: QueryStatementInfo[] = [];
  while (pending.length > 0) {
    let progressed = false;
    for (let i = 0; i < pending.length;) {
      const query = pending[i]!;
      const deps = (query.waitFor ?? []).filter((dep) => byId.has(dep));
      if (deps.every((dep) => done.has(dep))) {
        ordered.push(query);
        done.add(query.statementId);
        pending.splice(i, 1);
        progressed = true;
      } else {
        i++;
      }
    }
    if (!progressed) break;
  }
  return { ordered, cyclic: pending };
}

/** Evaluate the native parser's tree without importing React or running component renderers. */
export function evaluateSpec(result: ParseResult, queries: ReadonlyMap<string, unknown> = new Map(), overrides: Record<string, unknown> = {}, resolveQuery?: ResolveQuery): { root: ElementNode | null; errors: string[] } {
  const errors: string[] = [];
  const states = { ...result.stateDeclarations, ...overrides };
  const reading = new Set<string>();
  const resolvingQueries = new Set<string>();
  const defaults = new Map<string, unknown>();
  const ctx: EvaluationContext = {
    functions: mathRuntimeFunctions,
    reportError: (message) => { if (errors.length < 16) errors.push(message); },
    getState: (name) => {
      if (reading.has(name)) throw new Error(`Circular state default ${name}.`);
      reading.add(name);
      try { return resolve(states[name]); } finally { reading.delete(name); }
    },
    resolveRef: (name) => {
      if (queries.has(name)) return queries.get(name);
      if (defaults.has(name)) return defaults.get(name);
      if (resolvingQueries.has(name)) throw new Error(`Circular query reference ${name}.`);
      const query = result.queryStatements.find((query) => query.statementId === name);
      if (query && resolveQuery) {
        resolvingQueries.add(name);
        try {
          const tool = query.toolAST ? evaluate(query.toolAST, ctx) : null;
          const args = query.argsAST ? evaluate(query.argsAST, ctx) : {};
          if (typeof tool !== "string" || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("Query has an invalid tool name or arguments.");
          const value = resolveQuery(tool, args as Record<string, unknown>, name);
          defaults.set(name, value);
          return value;
        } finally { resolvingQueries.delete(name); }
      }
      const value = query?.defaultsAST ? evaluate(query.defaultsAST, ctx) : null;
      defaults.set(name, value);
      return value;
    },
  };
  const resolve = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    if ("k" in value && typeof value.k === "string") return evaluate(value as ASTNode, ctx, { library: { components: {} } });
    if (Array.isArray(value)) {
      let updated: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const item = resolve(value[i]);
        if (item !== value[i] && !updated) updated = value.slice();
        if (updated) updated[i] = item;
      }
      return updated ?? value;
    }
    const record = value as Record<string, unknown>;
    let updated: Record<string, unknown> | undefined;
    for (const [name, child] of Object.entries(record)) {
      const resolved = resolve(child);
      if (resolved !== child && !updated) updated = { ...record };
      if (updated) updated[name] = resolved;
    }
    return updated ?? value;
  };
  try {
    const root = resolve(result.root ?? result.rootExpression);
    return { root: root && typeof root === "object" && "type" in root && root.type === "element" ? root as ElementNode : null, errors };
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    return { root: null, errors };
  }
}

/** Components in a native parsed/evaluated tree, in reading order. */
export function specElements(value: unknown, out: ElementNode[] = []): ElementNode[] {
  if (Array.isArray(value)) for (const item of value) specElements(item, out);
  else if (value && typeof value === "object") {
    const node = value as Partial<ElementNode>;
    if (node.type === "element" && typeof node.typeName === "string" && node.props && typeof node.props === "object") {
      out.push(node as ElementNode);
      specElements(node.props, out);
    } else for (const item of Object.values(value)) specElements(item, out);
  }
  return out;
}

/** A literal value, or undefined when the node needs states, references, or expressions. */
export function literal(node: ASTNode | null): unknown {
  if (!node) return undefined;
  switch (node.k) {
    case "Str": case "Num": case "Bool": return node.v;
    case "Null": return null;
    case "Arr": { const values = node.els.map(literal); return values.includes(undefined) ? undefined : values; }
    case "Obj": { const entries = node.entries.map(([key, value]) => [key, literal(value)] as const); return entries.some(([, value]) => value === undefined) ? undefined : Object.fromEntries(entries); }
    default: return undefined;
  }
}

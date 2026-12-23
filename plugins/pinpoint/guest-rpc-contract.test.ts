import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { guestRpcContract, rpcContract } from "./server";

/**
 * Session Share cannot import Pinpoint, so it validates its real requests
 * against a checked-in JSON Schema copy of Pinpoint's guest RPC inputs. This
 * test fails when that fixture is out of date. Regenerate it with
 * `npm run generate:contract`, then copy the file byte for byte to
 * plugins/session-share/contracts/.
 */
const FIXTURE = resolve(import.meta.dirname, "contracts/pinpoint-guest-rpc.schema.json");
const PASS_METHODS = ["issueGuestPass", "revokeGuestPass"] as const;

function contractFixture(): string {
  const methods = [...Object.keys(guestRpcContract).sort(), ...PASS_METHODS];
  const contract = rpcContract as unknown as Record<string, { input: z.ZodType }>;
  const fixture = {
    $comment: "Generated from Pinpoint's rpcContract by guest-rpc-contract.test.ts. Do not edit. Session Share keeps an identical copy.",
    guestMethods: Object.keys(guestRpcContract).sort(),
    methods: Object.fromEntries(methods.map((method) => [
      method,
      { input: z.toJSONSchema(contract[method]!.input, { io: "input", unrepresentable: "any" }) },
    ])),
  };
  return `${JSON.stringify(fixture, null, 2)}\n`;
}

describe("guest RPC contract fixture", () => {
  it("matches Pinpoint's schemas", async () => {
    const expected = contractFixture();
    if (process.env.UPDATE_GUEST_RPC_CONTRACT === "1") await writeFile(FIXTURE, expected);
    const checkedIn = await readFile(FIXTURE, "utf8").catch(() => "");
    expect(checkedIn, "contracts/pinpoint-guest-rpc.schema.json is stale. Run `npm run generate:contract`.").toBe(expected);
  });

  it("keeps every guest input strict, so an extra field fails on both sides", () => {
    type InputSchema = { additionalProperties?: unknown; anyOf?: InputSchema[] };
    const fixture = JSON.parse(contractFixture()) as { methods: Record<string, { input: InputSchema }> };
    for (const [method, { input }] of Object.entries(fixture.methods)) {
      for (const branch of input.anyOf ?? [input]) expect(branch.additionalProperties, method).toBe(false);
    }
  });

  it("uses only rules that JSON Schema can express, so the fixture enforces what Pinpoint enforces", () => {
    const contract = rpcContract as unknown as Record<string, { input: z.ZodType }>;
    for (const method of [...Object.keys(guestRpcContract), ...PASS_METHODS]) {
      expect(unexpressibleRules(contract[method]!.input, method), method).toEqual([]);
    }
  });

  it("finds a refine, a transform, a catch and a trim", () => {
    const base = z.object({ comment: z.string() }).strict();
    expect(unexpressibleRules(base.refine((input) => input.comment.trim().length > 0), "refine")).toEqual(["refine: custom check"]);
    expect(unexpressibleRules(z.object({ comment: z.string().trim() }), "trim")).toEqual(["trim.comment: overwrite check"]);
    expect(unexpressibleRules(z.object({ kind: z.enum(["a"]).catch("a") }), "catch")).toEqual(["catch.kind: catch"]);
    expect(unexpressibleRules(z.string().transform(Number), "transform")).toContain("transform: pipe");
    expect(unexpressibleRules(base, "plain")).toEqual([]);
  });

  it("refuses a blank capture comment in the fixture as Pinpoint does, but allows it for a text edit", () => {
    const fixture = JSON.parse(contractFixture()) as { methods: Record<string, { input: unknown }> };
    const fromFixture = z.fromJSONSchema(fixture.methods.captureGuest!.input as Parameters<typeof z.fromJSONSchema>[0]);
    const pinpoint = (rpcContract as unknown as Record<string, { input: z.ZodType }>).captureGuest!.input;
    const capture = {
      isolationVersion: 1, threadId: "thread-contract", url: "https://preview.example.test/", reviewRef: "review_contract",
      participantRef: "participant_contract", pass: "pass_contract", comment: "Make this bigger", kind: "feedback",
    };
    const cases = [
      { input: capture, ok: true },
      { input: { ...capture, comment: "   \n\t" }, ok: false },
      { input: { ...capture, comment: "", kind: null }, ok: false },
      { input: { ...capture, comment: "", kind: undefined }, ok: false },
      { input: { ...capture, comment: "", kind: "text-edit", textOld: "Old", textNew: "New" }, ok: true },
      { input: { ...capture, kind: "unknown-kind" }, ok: false },
    ];
    for (const { input, ok } of cases) {
      expect(fromFixture.safeParse(input).success, `fixture: ${JSON.stringify(input)}`).toBe(ok);
      expect(pinpoint.safeParse(input).success, `pinpoint: ${JSON.stringify(input)}`).toBe(ok);
    }
  });

  it("refuses a blank reply in the fixture as Pinpoint does", () => {
    const fixture = JSON.parse(contractFixture()) as { methods: Record<string, { input: unknown }> };
    const fromFixture = z.fromJSONSchema(fixture.methods.replyGuest!.input as Parameters<typeof z.fromJSONSchema>[0]);
    const pinpoint = (rpcContract as unknown as Record<string, { input: z.ZodType }>).replyGuest!.input;
    const reply = {
      isolationVersion: 1, threadId: "thread-contract", url: "https://preview.example.test/", reviewRef: "review_contract",
      participantRef: "participant_contract", pass: "pass_contract", id: "ann_contract", text: "Agreed",
    };
    for (const [text, ok] of [["Agreed", true], ["  Agreed  ", true], ["   ", false], ["", false]] as const) {
      expect(fromFixture.safeParse({ ...reply, text }).success, `fixture: ${JSON.stringify(text)}`).toBe(ok);
      expect(pinpoint.safeParse({ ...reply, text }).success, `pinpoint: ${JSON.stringify(text)}`).toBe(ok);
    }
  });
});

// Zod rules that z.toJSONSchema drops or cannot write down. Each one makes
// Pinpoint refuse input that Session Share's fixture copy accepts.
const UNEXPRESSIBLE_TYPES = new Set(["pipe", "transform", "catch", "custom", "lazy", "promise", "function"]);
const UNEXPRESSIBLE_CHECKS = new Set(["custom", "overwrite"]);

type ZodNode = { _zod: { def: Record<string, unknown> & { type: string; checks?: ZodNode[]; check?: string } } };
const isZodNode = (value: unknown): value is ZodNode =>
  typeof value === "object" && value !== null && "_zod" in value && typeof (value as ZodNode)._zod?.def === "object";

function unexpressibleRules(schema: unknown, path: string, seen = new Set<unknown>()): string[] {
  if (!isZodNode(schema) || seen.has(schema)) return [];
  seen.add(schema);
  const { def } = schema._zod;
  const found: string[] = [];
  if (UNEXPRESSIBLE_TYPES.has(def.type)) found.push(`${path}: ${def.type}`);
  for (const check of def.checks ?? []) {
    const kind = check._zod.def.check;
    if (kind && UNEXPRESSIBLE_CHECKS.has(kind)) found.push(`${path}: ${kind} check`);
  }
  for (const [key, value] of Object.entries(def)) {
    if (key === "checks") continue;
    if (isZodNode(value)) found.push(...unexpressibleRules(value, path, seen));
    else if (Array.isArray(value)) value.forEach((item, index) => found.push(...unexpressibleRules(item, `${path}[${index}]`, seen)));
    else if (key === "shape" && value && typeof value === "object") {
      for (const [field, child] of Object.entries(value)) found.push(...unexpressibleRules(child, `${path}.${field}`, seen));
    }
  }
  return found;
}

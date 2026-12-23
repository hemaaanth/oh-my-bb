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
    const fixture = JSON.parse(contractFixture()) as { methods: Record<string, { input: { additionalProperties?: unknown } }> };
    for (const [method, { input }] of Object.entries(fixture.methods)) {
      expect(input.additionalProperties, method).toBe(false);
    }
  });
});

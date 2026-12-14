import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { optionalWorkspaceFile } from "./runtime.js";

describe("optionalWorkspaceFile", () => {
  it("joins POSIX and Windows workspace paths using experimental_joinHostPath", async () => {
    const reads: Array<{ hostId?: string; rootPath?: string; path: string }> = [];
    const host = createFakePluginHost({
      pluginId: "projects",
      sdk: {
        files: {
          read: async (input) => {
            reads.push({ hostId: input.hostId, rootPath: input.rootPath, path: input.path });
            return {
              content: "ACCOUNT=example.1password.com\n",
              contentEncoding: "utf8",
              byteSize: 28,
            };
          },
        },
      },
    });
    try {
      const posix = await optionalWorkspaceFile(host.bb, "host_posix", "/workspace/repo/", ".1password/accounts");
      expect(posix).toBe("ACCOUNT=example.1password.com\n");

      const windows = await optionalWorkspaceFile(host.bb, "host_win", "C:\\Users\\dev\\repo\\", ".1password/accounts");
      expect(windows).toBe("ACCOUNT=example.1password.com\n");

      expect(reads).toEqual([
        { hostId: "host_posix", rootPath: "/workspace/repo/", path: "/workspace/repo/.1password/accounts" },
        { hostId: "host_win", rootPath: "C:\\Users\\dev\\repo\\", path: "C:\\Users\\dev\\repo\\.1password\\accounts" },
      ]);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });

  it("returns empty string without calling files.read when workspacePath is not a valid host path", async () => {
    const reads: unknown[] = [];
    const host = createFakePluginHost({
      pluginId: "projects",
      sdk: {
        files: {
          read: async (input) => {
            reads.push(input);
            return { content: "", contentEncoding: "utf8", byteSize: 0 };
          },
        },
      },
    });
    try {
      const content = await optionalWorkspaceFile(host.bb, "host_1", "relative/workspace", ".1password/accounts");
      expect(content).toBe("");
      expect(reads).toEqual([]);
    } finally {
      await host.harness.lifecycle.dispose();
    }
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";

afterEach(cleanup);

describe("Task Workspaces context card row and sidebar row badge", () => {
  it("registers task threadContextCardRow and threadRowMetadata", async () => {
    const app = await loadPluginApp(() => import("./app"));
    expect(app.threadContextCardRows.map((row) => row.id)).toContain("task");
    expect(app.threadRowMetadata.map((item) => item.id)).toContain("task");
  });

  it("renders sidebar badge with task key and context card row opening Tasks", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const meta = app.threadRowMetadata.find((item) => item.id === "task")!;
    const cardRow = app.threadContextCardRows.find((row) => row.id === "task")!;

    const empty = renderSlot(
      { component: meta.component },
      { thread: { id: "thr-unlinked" } as never, data: {} },
    );
    expect(empty.container.textContent).toBe("");

    const badge = renderSlot(
      { component: meta.component },
      {
        thread: { id: "thr-1" } as never,
        data: {
          "thr-1": {
            taskId: "task-1",
            key: "ENG-42",
            title: "Ship unified cards",
            status: "doing",
            priority: "high",
          },
        },
      },
    );
    expect(badge.container.textContent).toContain("ENG-42");

    const slot = renderSlot(
      cardRow,
      { threadId: "thr-1", projectId: "proj-1", environment: null },
      {
        rpc: {
          threadTask: async () => ({
            projectId: "proj-1",
            attached: null,
            suggested: null,
            attachedTasks: [
              {
                id: "task-1",
                identifier: "ENG-42",
                identifiers: ["ENG-42"],
                title: "Ship unified cards",
                description: "",
                status: "doing",
                projectId: "proj-1",
                threadId: "thr-1",
                environmentId: null,
                threadIds: ["thr-1"],
                owner: null,
                mergePending: false,
                position: null,
                refs: [],
              },
            ],
          }),
        } as never,
      },
    );
    const btn = await slot.findByRole("button", { name: /ENG-42 Ship unified cards/ });
    expect(slot.container.textContent).toContain("In progress");
    fireEvent.click(btn);
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toPluginPanel",
      path: "tasks",
    });
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_makeActionContext } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ComposerDraftSnapshot, PluginComposerApi, PluginRpcResult } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";

type FormRpc = Pick<typeof rpcContract, "createTaskOptions" | "createProjectTask" | "suggestTaskProject">;
type BoardRpc = FormRpc & Pick<typeof rpcContract, "boardTasks" | "providerHealth">;
type Providers = PluginRpcResult<FormRpc["createTaskOptions"]>["providers"];
const projects = [
  { id: "p", name: "Personal", isPersonal: true, href: "/p", settingsHref: "/p/settings" },
  { id: "w", name: "widgets", isPersonal: false, href: "/w", settingsHref: "/w/settings" },
];
const inbox: Providers[number] = { provider: "akiflow", destinations: [{ id: "akiflow:inbox", label: "Inbox", projectId: "p", detail: "Akiflow" }], error: null };
const github: Providers[number] = { provider: "github", destinations: [{ id: "github:repo:acme/widgets", label: "acme/widgets", projectId: "w", detail: "Repository" }], error: null };
const team = (teamName: string, teamKey: string) => ({
  id: `linear:project:edge:team:${teamKey}`, label: "Edge Boost", detail: `Project · ${teamName}`,
  linear: { projectId: "edge", teamName, teamKey }, projectId: "w",
});
const created = { id: "saved", identifier: "AKI-1", title: "New task", status: "todo", projectId: "w", effectiveProjectId: "w",
  threadIds: [], owner: null, position: null, refs: [] };

beforeEach(() => {
  const storage = new Map();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const picker = (name: string) => screen.getByRole("combobox", { name });
async function choose(pickerName: string, optionName: RegExp) {
  fireEvent.keyDown(picker(pickerName), { key: "ArrowDown" });
  const option = await screen.findByRole("option", { name: optionName });
  fireEvent.keyDown(option, { key: "Enter" });
  await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
}

async function fromComposer(draft: ComposerDraftSnapshot, options: {
  providers?: Providers;
  create?: ReturnType<typeof vi.fn>;
  read?: ReturnType<typeof vi.fn>;
} = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const menu = app.composerCustomizations.find(({ id }) => id === "make-task")!;
  expect(menu.scopes).toEqual(["new-thread"]);
  expect(menu.sendMenu?.[0]?.label).toBe("Make a task…");
  const replace = vi.fn();
  const composer = { scope: { kind: "new-thread", projectId: "w" }, draft, replace, focus: vi.fn(), submit: vi.fn() } as unknown as PluginComposerApi;
  const create = options.create ?? vi.fn().mockResolvedValue(created);
  const slot = renderSlot<{}, FormRpc>(app.appOverlays.find(({ id }) => id === "make-task")!, {}, {
    pluginId: "task-workspaces",
    sidebarThreads: { status: "ready", projects, threads: [] },
    rpc: {
      createTaskOptions: () => ({ providers: options.providers ?? [inbox] }),
      createProjectTask: create,
      suggestTaskProject: () => null,
    },
    sdk: { projects: { attachments: { read: options.read } } },
  });
  menu.sendMenu![0]!.run({ ...experimental_makeActionContext(), composer });
  await screen.findByRole("dialog", { name: "New task" });
  await waitFor(() => expect(picker("Create in").textContent).not.toContain("Checking"));
  return { slot, replace, composer, create };
}

it("turns a new-thread draft into a task only after confirmation and guards later edits", async () => {
  const draft = { text: "Fix widgets\n\nKeep the details\nincluding newlines", mentions: [], attachments: [] };
  const { slot, composer, replace, create } = await fromComposer(draft);
  expect(screen.getByDisplayValue("Fix widgets")).toBeTruthy();
  expect((screen.getByLabelText("Task details") as HTMLTextAreaElement).value).toBe("Keep the details\nincluding newlines");
  expect(picker("BB project").textContent).toBe("widgets");
  expect(create).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  fireEvent.click(button("Create task"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(create).toHaveBeenCalledWith({ title: "Fix widgets", description: "Keep the details\nincluding newlines", projectId: "w", destinationId: "akiflow:inbox" });
  expect(composer.submit).not.toHaveBeenCalled();
  const update = replace.mock.calls[0]![0];
  expect(update(structuredClone(draft))).toEqual({ text: "", mentions: [], attachments: [] });
  const newer = { ...draft, text: "Edited" };
  expect(update(newer)).toBe(newer);
  const withFile = { ...draft, attachments: [{ name: "more.png", type: "localImage", path: "uploads/more.png" }] };
  expect(update(withFile)).toBe(withFile);
  const withMention = { ...draft, mentions: [{ kind: "project", projectId: "w", label: "widgets", from: 4, to: 11 }] };
  expect(update(withMention)).toBe(withMention);
  slot.unmount();
});

it("keeps the original draft on cancellation, including an oversized first line", async () => {
  const text = "A".repeat(510) + "\nMore context";
  const { slot, replace, create, composer } = await fromComposer({ text, mentions: [], attachments: [] });
  expect((screen.getByLabelText("Task details") as HTMLTextAreaElement).value).toBe(text);
  fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "X".repeat(501) } });
  expect(screen.getByRole("alert").textContent).toContain("500 characters");
  expect(button("Create task").disabled).toBe(true);
  fireEvent.click(button("Close"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(create).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  await waitFor(() => expect(composer.focus).toHaveBeenCalledOnce());
  slot.unmount();
});

it("shows one Linear project, requires the specific team, and sends the right native destination", async () => {
  const linear: Providers[number] = { provider: "linear", error: null, destinations: [
    team("Design", "DES"), team("Engineering", "ENG"), team("Engineering", "ENG"),
    { id: "linear:team:OTHER", label: "Edge Boost", detail: "Team · OTHER", linear: { projectId: null, teamName: "Edge Boost", teamKey: "OTHER" }, projectId: "w" },
  ] };
  const { slot, create } = await fromComposer({ text: "Draft", mentions: [], attachments: [] }, { providers: [linear, inbox] });
  expect(picker("Create in").textContent).toBe("Edge Boost");
  expect(picker("Linear team").textContent).toBe("Choose a team");
  expect(button("Create task").disabled).toBe(true);
  await choose("Create in", /Edge Boost \(OTHER\).*Linear team/);
  expect(screen.queryByRole("combobox", { name: "Linear team" })).toBeNull();
  expect(button("Create task").disabled).toBe(false);
  await choose("Create in", /Edge Boost.*Linear project/);
  expect(button("Create task").disabled).toBe(true);
  await choose("Linear team", /Engineering \(ENG\)/);
  expect(picker("Linear team").textContent).toBe("Engineering (ENG)");
  fireEvent.click(button("Create task"));
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ destinationId: "linear:project:edge:team:ENG" })));
  slot.unmount();
});

it("refreshes a removed Linear team without quietly redirecting the issue", async () => {
  const engineering = team("Engineering", "ENG");
  const design = team("Design", "DES");
  const linear: Providers[number] = { provider: "linear", error: null, destinations: [engineering, design] };
  localStorage.setItem("task-workspaces:new-task-in:w", engineering.id);
  const create = vi.fn().mockRejectedValueOnce(new Error("Team removed")).mockResolvedValue(created);
  const { slot } = await fromComposer({ text: "Polish", mentions: [], attachments: [] }, { providers: [linear], create });
  expect(picker("Linear team").textContent).toBe("Engineering (ENG)");
  linear.destinations = [design];
  fireEvent.click(button("Create task"));
  expect((await screen.findByRole("alert")).textContent).toBe("Team removed");
  await waitFor(() => expect(picker("Create in").textContent).toBe("Choose a destination"));
  expect(button("Create task").disabled).toBe(true);
  expect(localStorage.getItem("task-workspaces:new-task-in:w")).toBe(engineering.id);
  await choose("Create in", /Edge Boost.*Linear project/);
  expect(picker("Linear team").textContent).toBe("Design (DES)");
  fireEvent.click(button("Create task"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Polish", destinationId: design.id }));
  expect(localStorage.getItem("task-workspaces:new-task-in:w")).toBe(design.id);
  slot.unmount();
});

it("keeps text, screenshot and project on failure, then lets the author choose a different source", async () => {
  const request = Promise.withResolvers<unknown>();
  const create = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValue(created);
  const read = vi.fn().mockResolvedValue({ bytes: Uint8Array.of(1, 2, 3), mimeType: "image/png", sizeBytes: 3 });
  const providers = [github, inbox];
  const { slot, replace } = await fromComposer({
    text: "Fix failure\nContext", mentions: [],
    attachments: [{ name: "example.png", type: "localImage", path: "attachments/example.png", sourceProjectId: "origin" }],
  }, { providers, create, read });
  expect(await screen.findByAltText("example.png")).toBeTruthy();
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ projectId: "origin", path: "attachments/example.png" }));
  fireEvent.change(screen.getByLabelText("Task details"), { target: { value: "Updated detail" } });
  const submit = button("Create task");
  fireEvent.click(submit);
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  fireEvent.click(button("Close"));
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(create).toHaveBeenCalledTimes(1);
  providers.shift();
  request.reject(new Error("GitHub Issues is unavailable"));
  expect((await screen.findByRole("alert")).textContent).toContain("GitHub Issues is unavailable");
  expect(screen.getByDisplayValue("Fix failure")).toBeTruthy();
  expect(screen.getByDisplayValue("Updated detail")).toBeTruthy();
  expect(screen.getByAltText("example.png")).toBeTruthy();
  expect(picker("BB project").textContent).toBe("widgets");
  expect(picker("Create in").textContent).toBe("Choose a destination");
  expect(submit.disabled).toBe(true);
  expect(replace).not.toHaveBeenCalled();
  expect(localStorage.getItem("task-workspaces:new-task-in:w")).toBeNull();
  await choose("Create in", /Akiflow Inbox/);
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(create.mock.calls[1]![0]).toEqual({
    ...create.mock.calls[0]![0], destinationId: "akiflow:inbox",
    images: [{ name: "example.png", dataUrl: "data:image/png;base64,AQID" }],
  });
  expect(localStorage.getItem("task-workspaces:new-task-in:w")).toBe("akiflow:inbox");
  slot.unmount();
});

it("leaves unsupported composer files in the draft", async () => {
  const { slot, replace, create } = await fromComposer({
    text: "A task", mentions: [],
    attachments: [{ type: "localFile", path: "/machine/file.txt", hostId: "host", name: "file.txt" }],
  });
  expect(await screen.findByText(/Your original draft will stay/)).toBeTruthy();
  fireEvent.click(button("Create task"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(create.mock.calls[0]![0]).not.toHaveProperty("images");
  expect(replace).not.toHaveBeenCalled();
  slot.unmount();
});

async function board(suggest: ReturnType<typeof vi.fn>, create = vi.fn().mockResolvedValue(created)) {
  const app = await loadPluginApp(() => import("./app"));
  const slot = renderSlot<{ subPath: string }, BoardRpc>(app.navPanels.find(({ id }) => id === "tasks")!, { subPath: "" }, {
    sidebarThreads: { status: "ready", projects, threads: [] },
    rpc: {
      boardTasks: () => ({ tasks: [], hiddenProjectIds: [], linkedThreadIds: [] }),
      providerHealth: () => [], createTaskOptions: () => ({ providers: [github, inbox] }),
      createProjectTask: create, suggestTaskProject: suggest,
    },
  });
  await screen.findByRole("button", { name: "New task in Now" });
  return slot;
}

it.each(["Create task", "Create & start chat"])("retains the Now draft after %s fails", async (action) => {
  const create = vi.fn().mockRejectedValue(new Error("Provider unavailable"));
  const slot = await board(vi.fn(), create);
  fireEvent.click(button("New task in Now"));
  fireEvent.change(await screen.findByLabelText("Task title"), { target: { value: "Try again" } });
  await waitFor(() => expect(button(action).disabled).toBe(false));
  fireEvent.click(button(action));
  expect((await screen.findByRole("alert")).textContent).toContain("Provider unavailable");
  expect(screen.getByDisplayValue("Try again")).toBeTruthy();
  expect(button(action).disabled).toBe(false);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ priority: "urgent" }));
  expect(screen.queryByText("Try again")).toBeNull();
  slot.unmount();
});

it("debounces title and details, ignores stale suggestions, and respects a manual choice", async () => {
  const pending = Promise.withResolvers<unknown>();
  const result = { suggestion: { id: "w", probability: 1 }, autoApply: true, noProject: null };
  const suggest = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(result);
  const slot = await board(suggest);
  fireEvent.click(button("New task"));
  const title = await screen.findByLabelText("Task title");
  expect(picker("BB project").textContent).toBe("personal");
  fireEvent.change(title, { target: { value: "Improve widgets" } });
  await waitFor(() => expect(suggest).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByLabelText("Task details"), { target: { value: "Include tests" } });
  await act(async () => pending.resolve(result));
  expect(picker("BB project").textContent).toBe("personal");
  await waitFor(() => expect(picker("BB project").textContent).toBe("widgets"));
  expect(await screen.findByText("100%")).toBeTruthy();
  expect(suggest).toHaveBeenLastCalledWith({ prompt: "Improve widgets\n\nInclude tests" });
  expect(picker("Create in").textContent).toBe("acme/widgets");
  fireEvent.change(screen.getByLabelText("Task details"), { target: { value: "" } });
  fireEvent.change(title, { target: { value: "Short" } });
  expect(picker("BB project").textContent).toBe("widgets");
  await choose("BB project", /personal/);
  fireEvent.change(title, { target: { value: "Improve widgets again" } });
  await screen.findByText("Use suggestion");
  expect(picker("BB project").textContent).toBe("personal");
  expect(picker("Create in").textContent).toBe("Akiflow Inbox");
  fireEvent.click(button("Use suggestion"));
  expect(picker("BB project").textContent).toBe("widgets");
  slot.unmount();
});

it("keeps a project card's selection when Jev suggests a different project", async () => {
  const suggest = vi.fn().mockResolvedValue({ suggestion: { id: "w", probability: 1 }, autoApply: true, noProject: null });
  const slot = await board(suggest);
  fireEvent.click(within(screen.getByRole("region", { name: "All tasks" })).getByRole("button", { name: /All tasks/ }));
  // All cards must share a single grid row layout, including folded and empty projects.
  const personal = await screen.findByRole("region", { name: "personal" });
  const widgets = screen.getByRole("region", { name: "widgets" });
  expect(personal.parentElement).toBe(widgets.parentElement);
  expect(personal.parentElement?.classList.contains("grid")).toBe(true);
  fireEvent.click(await screen.findByRole("button", { name: "New task in personal" }));
  fireEvent.change(await screen.findByLabelText("Task title"), { target: { value: "Improve widgets" } });
  await screen.findByText("Use suggestion");
  expect(picker("BB project").textContent).toBe("personal");
  slot.unmount();
});

it("offers a low-confidence match without switching the current destination", async () => {
  const suggest = vi.fn().mockResolvedValue({ suggestion: { id: "w", probability: 0.64 }, noProject: null, autoApply: false });
  const slot = await board(suggest);
  fireEvent.click(button("New task"));
  fireEvent.change(await screen.findByLabelText("Task title"), { target: { value: "Check delivery details" } });
  await screen.findByText("64%");
  expect(picker("BB project").textContent).toBe("personal");
  expect(picker("Create in").textContent).toBe("Akiflow Inbox");
  fireEvent.click(button("Use suggestion"));
  expect(picker("BB project").textContent).toBe("widgets");
  expect(picker("Create in").textContent).toBe("acme/widgets");
  slot.unmount();
});

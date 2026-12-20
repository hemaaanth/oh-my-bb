// @vitest-environment jsdom
// Field rules, ported from GenUI ui/components/fieldLogic.test.ts and choose-logic.test.ts (Apache-2.0), and what a Form sends.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Renderer, type ActionEvent } from "@openuidev/react-lang";
import { AttachmentsProvider, type AttachmentsHandle } from "../attachments.js";
import { specLibrary } from "../catalog.js";
import { fallbackHost, HostContext, type UploadedAttachment } from "../host.js";
import { CANCELLED_SENTINEL, SentContext } from "../kit.js";
import { blankRow, decimals, followUpMessage, followUpPrompts, isoDate, sentFollowUps, itemProblem, optionsOf, parseNumberInput, ratingMax, replaceItem, stepBy, stepRange, stepperValue, swatchColors, tableColumns } from "./inputs.js";

// A host that can send to the thread, like chat. The default host is a page, where sending is read-only.
const chat = { ...fallbackHost, kind: "chat" as const, replies: true };

afterEach(cleanup);

describe("Stepper rules", () => {
  it("counts written decimal places", () => {
    expect([decimals(3), decimals(0.25), decimals(1e-7), decimals(1.5e-7), decimals(1e21)]).toEqual([0, 2, 7, 8, 0]);
  });

  it("defaults the step to 1 and never lets max sit below min", () => {
    expect(stepRange(undefined, undefined, undefined)).toEqual({ min: null, max: null, step: 1 });
    expect(stepRange(0, 10, -2).step).toBe(1);
    expect(stepRange(5, 2, 1)).toEqual({ min: 5, max: 5, step: 1 });
  });

  it("steps without float drift, clamps, and jumps to bounds", () => {
    const range = stepRange(0, 1, 0.1);
    expect(stepBy(stepBy(0.1, 1, range), 1, range)).toBe(0.3);
    expect(stepBy(1.15, 1, stepRange(null, null, 0.05))).toBe(1.2);
    expect(stepBy(1.25, 1, stepRange(null, null, 1))).toBe(2.25);
    expect(stepBy(0.9, 1, range)).toBe(1);
    expect(stepBy(4, Infinity, stepRange(0, 9, 1))).toBe(9);
    expect(stepBy(4, Infinity, stepRange(0, null, 1))).toBe(4);
  });

  it("starts from min, else 0, and clamps a preset", () => {
    expect(stepperValue(undefined, stepRange(2, 8, 1))).toBe(2);
    expect(stepperValue(undefined, stepRange(null, null, 1))).toBe(0);
    expect(stepperValue(12, stepRange(0, 10, 1))).toBe(10);
    expect(stepperValue("7", stepRange(1, 10, 1))).toBe(1);
  });
});

describe("field values", () => {
  it("reads options as strings or objects and skips half-written ones", () => {
    expect(optionsOf(["a", { label: "B", value: "b", detail: "Second" }, { value: "c" }, { detail: "x" }, "a", null])).toEqual([
      { value: "a", label: "a", detail: undefined, icon: undefined },
      { value: "b", label: "B", detail: "Second", icon: undefined },
      { value: "c", label: "c", detail: undefined, icon: undefined },
    ]);
    expect(optionsOf("a")).toEqual([]);
  });

  it("accepts real yyyy-mm-dd dates only", () => {
    expect(isoDate("2024-02-29")).toBe("2024-02-29");
    expect(isoDate("2026-02-29")).toBeNull();
    expect(isoDate("2026-2-1")).toBeNull();
  });

  it("keeps the star count from 1 to 10", () => {
    expect([ratingMax(undefined), ratingMax(0), ratingMax(7.4), ratingMax(40)]).toEqual([5, 1, 7, 10]);
  });

  it("refuses empty and repeated list items", () => {
    expect(itemProblem(["a"], "   ")).toBe("empty");
    expect(itemProblem(["a"], " a ")).toBe("duplicate");
    expect(replaceItem(["a", "b"], 0, " c ")).toEqual(["c", "b"]);
    expect(replaceItem(["a", "b"], 0, "b")).toBeNull();
    expect(replaceItem(["a", "b"], 0, " a ")).toBeNull();
    expect(replaceItem(["a", "b"], 5, "c")).toBeNull();
  });

  it("splits colours it can read from ones it cannot", () => {
    expect(swatchColors(["#fff", { value: "red", name: "Red" }, "not a colour!", "#FFF", { name: "half" }])).toEqual({ colors: [{ value: "#fff", name: undefined }, { value: "red", name: "Red" }], invalid: ["not a colour!"] });
  });

  it("types table columns from their first filled cell", () => {
    const columns = tableColumns(["item", { key: "qty", label: "Qty" }, { key: "gift", type: "boolean" }, "item", { label: "no key" }], [{ item: "", qty: 2 }]);
    expect(columns).toEqual([{ key: "item", label: "Item", type: "text" }, { key: "qty", label: "Qty", type: "number" }, { key: "gift", label: "Gift", type: "boolean" }]);
    expect(blankRow(columns)).toEqual({ item: "", qty: null, gift: false });
  });

  it("reads plain, grouped, and decimal-comma numbers", () => {
    expect(["12", "-3.5", "1,234.5", "1,234", "3,5", "0,250", " 1 000 ", ".5"].map(parseNumberInput)).toEqual([12, -3.5, 1234.5, 1234, 3.5, 0.25, 1000, 0.5]);
    expect(parseNumberInput("  ")).toBeNull();
    expect(["-", "1.", "12abc", "1e400"].map(parseNumberInput)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("keeps follow-up prompts once each", () => {
    expect(followUpPrompts([" Why? ", "", { text: "x" }, 3, "Why?"])).toEqual(["Why?", "3"]);
  });

  it("sends picked follow-ups as one message with optional comments and reads them back", () => {
    expect(followUpMessage(["Why?"])).toBe("Why?");
    expect(followUpMessage(["Why?", "How?"])).toBe("- Why?\n- How?");
    expect(followUpMessage(["Why?", "How?"], "Open PRs too")).toBe("- Why?\n- How?\n\nAdditional comments: Open PRs too");
    expect(followUpMessage([], "Just a note")).toBe("Just a note");
    expect([...sentFollowUps("- Why?\n- How?", ["Why?", "How?", "When?"])]).toEqual(["Why?", "How?"]);
    expect([...sentFollowUps("When?", ["Why?", "When?"])]).toEqual(["When?"]);
    expect([...sentFollowUps(CANCELLED_SENTINEL, ["Why?", "When?"])]).toEqual([]);
  });
});

describe("Form", () => {
  it("keeps the switch track fixed when a long toggle label wraps", async () => {
    const label = "Include the full report and supporting documents in the archive when the review is complete";
    const code = `root = Form("f", [Toggle("archive", "${label}", true)], [Button("Save")])`;
    render(<HostContext.Provider value={chat}><Renderer response={code} library={specLibrary} isStreaming={false} /></HostContext.Provider>);
    const toggle = await screen.findByRole("switch", { name: label, checked: true });
    expect(toggle.firstElementChild?.classList).toContain("shrink-0");
    expect(toggle.classList).toContain("text-start");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("sends preset, shown, and bound values, not only edited ones", async () => {
    const events: ActionEvent[] = [];
    const code = [
      `$note = "ship it"`,
      `root = Form("f", [Input("note", "Note", null, $note), Stepper("seats", "Seats", 2, 9), Checklist("steps", ["Plan", "Build"], "Steps", ["Plan"]), Toggle("notify", "Notify"), EditableTable("rows", ["item"], "Rows", [{item: "Tea"}])], [Button("Go")])`,
    ].join("\n");
    render(<HostContext.Provider value={chat}><Renderer response={code} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} /></HostContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "Increase" }));
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await waitFor(() => expect(events).toHaveLength(1));
    const values = Object.fromEntries(Object.entries(events[0]!.formState?.f as Record<string, { value: unknown }>).map(([name, entry]) => [name, entry.value]));
    expect(values).toEqual({ note: "ship it", seats: 3, steps: ["Plan"], rows: '[{"item":"Tea"}]' });
  });

  it("sends a follow-up prompt alone only when multiple is explicitly false", async () => {
    const events: ActionEvent[] = [];
    render(<HostContext.Provider value={chat}><Renderer response={`root = FollowUps(["Why?", "How?"], null, false)`} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} /></HostContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "How?" }));
    await waitFor(() => expect(events.map((event) => [event.humanFriendlyMessage, event.formName])).toEqual([["How?", undefined]]));
  });

  it("defaults FollowUps to a multi-select checklist with Select all, Additional comments, Different direction, and Cancel", async () => {
    const events: ActionEvent[] = [];
    render(<HostContext.Provider value={chat}><Renderer response={`root = FollowUps(["Why?", "How?", "When?"], "Next steps")`} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} /></HostContext.Provider>);
    const cont = await screen.findByRole("button", { name: "Continue" });
    expect(cont.hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByRole("button", { name: "Continue (3)" }).hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: "How?" }));
    fireEvent.change(screen.getByLabelText("Additional comments (optional)"), { target: { value: "Include tests" } });
    // Sent in the order shown, not the order picked, with comments appended.
    fireEvent.click(screen.getByRole("button", { name: "Continue (2)" }));
    await waitFor(() => expect(events).toHaveLength(1));
    expect([events[0]!.humanFriendlyMessage, events[0]!.formName, events[0]!.params]).toEqual([
      "- Why?\n- When?\n\nAdditional comments: Include tests",
      undefined,
      { quote: "Next steps", answer: "- Why?\n- When?\n\nAdditional comments: Include tests" },
    ]);
  });

  it("supports Different direction and Cancel on FollowUps", async () => {
    const events: ActionEvent[] = [];
    const cancel = vi.fn();
    render(
      <HostContext.Provider value={chat}>
        <SentContext.Provider value={{ sent: {}, unlock: () => undefined, cancel }}>
          <Renderer response={`root = FollowUps(["Step A", "Step B"], "Next")`} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} />
        </SentContext.Provider>
      </HostContext.Provider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Different direction" }));
    const box = screen.getByLabelText("What direction should we take instead?");
    fireEvent.change(box, { target: { value: "Focus on performance first" } });
    fireEvent.click(screen.getByRole("button", { name: "Send direction" }));
    await waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]!.params).toEqual({ quote: "Next", answer: "Focus on performance first", direction: true });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledWith("");
  });

  it("keeps the sent picks checked and locked after a reload, and shows Cancelled when dismissed", async () => {
    const sent = { sent: { "": "- Why?\n- When?" }, unlock: () => undefined };
    render(<HostContext.Provider value={chat}><SentContext.Provider value={sent}><Renderer response={`root = FollowUps(["Why?", "How?", "When?"])`} library={specLibrary} isStreaming={false} /></SentContext.Provider></HostContext.Provider>);
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes.map((box) => [(box as HTMLInputElement).checked, box.hasAttribute("disabled")])).toEqual([[true, true], [false, true], [true, true]]);
    expect(screen.getByRole("status").textContent).toContain("Sent to the thread");
    cleanup();
    const cancelled = { sent: { "": CANCELLED_SENTINEL }, unlock: () => undefined };
    render(<HostContext.Provider value={chat}><SentContext.Provider value={cancelled}><Renderer response={`root = FollowUps(["Why?", "How?"])`} library={specLibrary} isStreaming={false} /></SentContext.Provider></HostContext.Provider>);
    expect((await screen.findByRole("status")).textContent).toContain("Cancelled");
    expect(screen.getByRole("button", { name: "Reopen" })).toBeTruthy();
  });

  it("auto-adds Additional comments, Different direction (bypassing validation), and Cancel to interactive Forms without duplicating notes", async () => {
    const events: ActionEvent[] = [];
    const cancel = vi.fn();
    const code = `root = Form("plan", [Choice("env", ["Staging", "Prod"], "Env", false, null, {required: true})], [Button("Start")])`;
    render(
      <HostContext.Provider value={chat}>
        <SentContext.Provider value={{ sent: {}, unlock: () => undefined, cancel }}>
          <Renderer response={code} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} />
        </SentContext.Provider>
      </HostContext.Provider>,
    );
    const notes = await screen.findByLabelText("Additional comments (optional)");
    fireEvent.change(notes, { target: { value: "Actually let's pause and rethink" } });
    // Different direction bypasses required validation on Choice("env")
    fireEvent.click(screen.getByRole("button", { name: "Different direction" }));
    await waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]!.params).toEqual({ direction: true, answer: "Actually let's pause and rethink" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledWith("plan");

    // A Form that already has a notes TextArea does not render a duplicate Additional comments box.
    cleanup();
    const withNotes = `root = Form("plan2", [Choice("env", ["Staging", "Prod"], "Env"), TextArea("notes", "Anything else?")], [Button("Start")])`;
    render(<HostContext.Provider value={chat}><Renderer response={withNotes} library={specLibrary} isStreaming={false} /></HostContext.Provider>);
    expect(await screen.findByLabelText("Anything else?")).toBeTruthy();
    expect(screen.queryByLabelText("Additional comments (optional)")).toBeNull();
  });

  it("accepts pasted images and dropped files in inline Form inputs and exposes them via AttachmentsProvider", async () => {
    const uploadAttachment = vi.fn(async (file: File): Promise<UploadedAttachment> => ({
      type: file.type.startsWith("image/") ? "localImage" : "localFile",
      path: `uploaded/${file.name}`,
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      previewUrl: file.type.startsWith("image/") ? "blob:preview-1" : undefined,
    }));
    const handleRef: { current: AttachmentsHandle | null } = { current: null };
    const code = `root = Form("feedback", [Choice("status", ["Good", "Needs work"], "Look")], [Button("Continue")])`;
    render(
      <HostContext.Provider value={{ ...chat, uploadAttachment }}>
        <AttachmentsProvider handleRef={handleRef}>
          <Renderer response={code} library={specLibrary} isStreaming={false} />
        </AttachmentsProvider>
      </HostContext.Provider>,
    );
    const textarea = await screen.findByLabelText("Additional comments (optional)");
    const shot = new File([new Uint8Array([1, 2, 3])], "screenshot.png", { type: "image/png" });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => shot }],
        files: [shot],
        getData: () => "",
      },
    });
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("screenshot.png")).toBeTruthy();
    expect(handleRef.current?.getItems("feedback")).toHaveLength(1);

    const logFile = new File(["error line"], "trace.log", { type: "text/plain" });
    fireEvent.drop(screen.getByRole("form", { name: "feedback" }), {
      dataTransfer: { files: [logFile], types: ["Files"] },
    });
    await waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("trace.log")).toBeTruthy();
    expect(handleRef.current?.getItems("feedback")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Remove screenshot.png" }));
    expect(screen.queryByText("screenshot.png")).toBeNull();
    expect(handleRef.current?.getItems("feedback")).toHaveLength(1);
  });

  it("auto-upgrades single-select combo cards and next-steps Choice/Radio controls to multi-select with Select all", async () => {
    const events: ActionEvent[] = [];
    const comboCode = `root = Form("combo", [OptionCards("right", ["Alpha", "Beta", "Both"], "Which?")], [Button("Continue")])`;
    render(<HostContext.Provider value={chat}><Renderer response={comboCode} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} /></HostContext.Provider>);
    expect(await screen.findByText("Alpha")).toBeTruthy();
    expect(screen.getByText("Beta")).toBeTruthy();
    // Pure synthetic "Both" card is stripped and replaced by multi-select + Select all.
    expect(screen.queryByText("Both")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(events).toHaveLength(1));
    expect((events[0]!.formState?.combo as Record<string, { value: unknown }>).right.value).toEqual(["Alpha", "Beta"]);

    cleanup();
    events.length = 0;
    const nextStepsChoice = `root = Form("steps", [Choice("focus", ["Patch live card", "Try @page mention", "Commit Wave 5"], "Try next")], [Button("Continue")])`;
    render(<HostContext.Provider value={chat}><Renderer response={nextStepsChoice} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} /></HostContext.Provider>);
    fireEvent.click(await screen.findByRole("button", { name: "Patch live card" }));
    fireEvent.click(screen.getByRole("button", { name: "Commit Wave 5" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(events).toHaveLength(1));
    expect((events[0]!.formState?.steps as Record<string, { value: unknown }>).focus.value).toEqual(["Patch live card", "Commit Wave 5"]);

    cleanup();
    const comboRadio = `root = Form("rad", [Radio("pick", ["One", "Two", "Mix"], "Pick")], [Button("Continue")])`;
    render(<HostContext.Provider value={chat}><Renderer response={comboRadio} library={specLibrary} isStreaming={false} /></HostContext.Provider>);
    const boxes = await screen.findAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    expect(screen.queryByText("Mix")).toBeNull();
  });

  it("blocks Form submission when built-in rules fail and submits once corrected", async () => {
    const events: ActionEvent[] = [];
    const code = `root = Form("signup", [Input("name", "Name", "Ada", null, {required: true, minLength: 3}), Input("email", "Email", "a@b.co", null, ["required", "email"]), Select("plan", ["Free", "Pro"], "Plan", "Pick one", null, {required: true}), Stepper("seats", "Seats", 0, 10, 1, 1, {min: 2})], [Button("Create")])`;
    render(<HostContext.Provider value={chat}><Renderer response={code} library={specLibrary} isStreaming={false} onAction={(event) => events.push(event)} /></HostContext.Provider>);

    fireEvent.click(await screen.findByRole("button", { name: "Create" }));
    expect(events).toHaveLength(0);
    expect(screen.getAllByRole("alert").map((el) => el.textContent)).toContain("Must be at least 2");
    expect(screen.getAllByRole("alert").map((el) => el.textContent)).toContain("This field is required");

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ada Lovelace" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("Plan"), { target: { value: "Pro" } });
    fireEvent.click(screen.getByRole("button", { name: "Increase" }));

    await waitFor(() => expect(screen.queryAllByRole("alert")).toEqual([]));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(events).toHaveLength(1));
  });
});

import { describe, expect, it } from "vitest";
import { ADDITIONAL_COMMENTS_FIELD, answerLine, formFields, messageFor, replyParts } from "./answers.js";

const el = (typeName: string, props: Record<string, unknown>) => ({ type: "element", typeName, props, partial: false });

// Form("f", [Stack([Choice("check", [{label: "Yes, it shows", value: "yes"}, "No"], "Did it work?")]), Toggle("notify", "Notify me"), Input("release_target")], [Button("Send"), Button("Approve")])
const parsed = {
  root: el("Stack", { children: [el("Form", {
    name: "f",
    fields: [
      el("Stack", { children: [el("Choice", { name: "check", label: "Did it work?", options: [{ label: "Yes, it shows", value: "yes" }, "No"] })] }),
      el("Toggle", { name: "notify", label: "Notify me" }),
      el("Input", { name: "release_target" }),
    ],
    buttons: [el("Button", { label: "Send" }), el("Button", { label: "Approve" })],
  })] }),
} as never;

// The same form with one button: clicking it is not a choice.
const lone = { root: el("Stack", { children: [el("Form", {
  name: "f",
  fields: [el("Choice", { name: "check", label: "Which do you want?", options: ["One field", "Keep both"] }), el("Toggle", { name: "notify", label: "Notify me" })],
  buttons: [el("Button", { label: "Apply" })],
})] }) } as never;

const event = (button: string, answers: Record<string, unknown>) =>
  ({ humanFriendlyMessage: button, formName: "f", formState: { f: Object.fromEntries(Object.entries(answers).map(([name, value]) => [name, { value }])) } }) as never;

describe("reply text", () => {
  it("sends a lone answer as one line, with labels instead of names, and drops a generic Send", () => {
    expect(messageFor(event("Send", { check: "yes" }), formFields(parsed))).toBe("Did it work? Yes, it shows");
  });

  it("lists several answers, leaves out empty ones, and keeps a meaningful button", () => {
    const fields = formFields(parsed);
    expect(messageFor(event("Send", { notify: true, release_target: "", check: "No" }), fields)).toBe("- Did it work? No\n- Notify me: Yes");
    expect(messageFor(event("Approve", { release_target: "prod" }), fields)).toBe("Approve\n- Release target: prod");
  });

  it("drops the label of a form's only button, which chose nothing", () => {
    const fields = formFields(lone);
    expect(messageFor(event("Apply", { check: "One field" }), fields)).toBe("Which do you want? One field");
    expect(replyParts(event("Apply", { check: "One field" }), fields)).toEqual({ text: "One field", quote: "Which do you want?", context: "Reply to a card:\nWhich do you want? One field" });
    expect(replyParts(event("Apply", { check: "Keep both", notify: true }), fields, "Ranking").text).toBe("Which do you want? Keep both · Notify me: Yes");
    expect(messageFor(event("Apply", {}), fields)).toBe("Apply");
  });

  it("still sends the button when nothing was answered", () => {
    expect(messageFor(event("Send", { notify: "" }))).toBe("Send");
  });

  it("joins a label and an answer the way a person would", () => {
    expect(answerLine("Which format?", "CSV")).toBe("Which format? CSV");
    expect(answerLine("Format:", "CSV")).toBe("Format: CSV");
  });

  it("splits a reply like a quoted chat reply: the answer in the bubble, the question in the quote", () => {
    const fields = formFields(parsed);
    expect(replyParts(event("Send", { check: "yes" }), fields)).toEqual({ text: "Yes, it shows", quote: "Did it work?", context: "Reply to a card:\nDid it work? Yes, it shows" });
    expect(replyParts(event("Send", { check: "No", notify: true }), fields, " Launch ")).toEqual({ text: "Did it work? No · Notify me: Yes", quote: "Launch", context: "Reply to a card:\n- Did it work? No\n- Notify me: Yes" });
    expect(replyParts(event("Approve", { release_target: "x".repeat(130) }), fields).text).toBe(`Approve\n\n- Release target: ${"x".repeat(130)}`);
    // A plain button has nothing to quote, and the agent needs no second copy.
    expect(replyParts(event("Show me the logs", {}))).toEqual({ text: "Show me the logs", context: null });
  });

  it("uses a Decision's question and option as they come", () => {
    const decision = { humanFriendlyMessage: "Launch date? Nov 4", formName: "launch", params: { quote: "Launch date?", answer: "Nov 4" } } as never;
    expect(replyParts(decision)).toEqual({ text: "Nov 4", quote: "Launch date?", context: "Reply to a card:\nLaunch date? Nov 4" });
  });

  it("forwards @ToAssistant context to agent-only context without cluttering the user bubble", () => {
    const eventOnly = { humanFriendlyMessage: "Inspect deploy", params: { context: { deployId: "d-42", env: "prod" } } } as never;
    expect(replyParts(eventOnly)).toEqual({
      text: "Inspect deploy",
      context: 'Context:\n{\n  "deployId": "d-42",\n  "env": "prod"\n}',
    });
    const withForm = {
      humanFriendlyMessage: "Send",
      formName: "f",
      formState: { f: { check: { value: "yes" } } },
      params: { context: "rollout-v2" },
    } as never;
    expect(replyParts(withForm, formFields(parsed))).toEqual({
      text: "Yes, it shows",
      quote: "Did it work?",
      context: "Reply to a card:\nDid it work? Yes, it shows\n\nContext:\nrollout-v2",
    });
  });

  it("formats built-in Additional comments last and isolates Different direction replies", () => {
    const fields = formFields(parsed);
    expect(messageFor(event("Send", { [ADDITIONAL_COMMENTS_FIELD]: "Check Safari too", check: "yes" }), fields))
      .toBe("- Did it work? Yes, it shows\n- Additional comments: Check Safari too");
    const direction = {
      humanFriendlyMessage: "Different direction:\nLet's skip this and redesign",
      formName: "f",
      formState: { f: { check: { value: "yes" } } },
      params: { direction: true, answer: "Let's skip this and redesign" },
    } as never;
    expect(replyParts(direction, fields, "Launch")).toEqual({
      text: "Different direction:\nLet's skip this and redesign",
      quote: "Launch",
      context: null,
    });
  });
});

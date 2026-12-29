import { describe, expect, it } from "vitest";
import { completeWords, REDACTED, redactSecrets } from "./redact.js";

// Built at run time, so no scanner mistakes these fakes for real keys.
const fake = (prefix: string, length = 36, char = "a") => prefix + char.repeat(length);
const GITHUB = fake("ghp_");
const GITHUB_PAT = fake("github_pat_", 40, "B");
const OPENAI = fake("sk-proj-", 40, "x");
const ANTHROPIC = fake("sk-ant-api03-", 40, "y");
const AWS = "AKIA" + "Q".repeat(16);
const JWT = ["eyJ" + "h".repeat(16), "eyJ" + "p".repeat(24), "s".repeat(32)].join(".");
const PEM = ["-----BEGIN RSA PRIVATE KEY-----", "M".repeat(64), "N".repeat(64), "-----END RSA PRIVATE KEY-----"].join("\n");

describe("redactSecrets", () => {
  it.each([
    ["a GitHub token", `push with ${GITHUB} now`, GITHUB],
    ["a fine-grained GitHub token", `token ${GITHUB_PAT}`, GITHUB_PAT],
    ["an OpenAI key", `key is ${OPENAI}.`, OPENAI],
    ["an Anthropic key", `use ${ANTHROPIC}`, ANTHROPIC],
    ["an AWS access key id", `id ${AWS} here`, AWS],
    ["a JWT", `cookie=${JWT}`, JWT],
    ["a Slack token", `slack ${fake("xoxb-", 24, "1")}`, fake("xoxb-", 24, "1")],
    ["a Stripe key", `stripe ${fake("sk_live_", 24, "z")}`, fake("sk_live_", 24, "z")],
    ["an npm token", `npm ${fake("npm_", 36, "n")}`, fake("npm_", 36, "n")],
  ])("removes %s", (_name, text, secret) => {
    const result = redactSecrets(text);
    expect(result).not.toContain(secret);
    expect(result).toContain(REDACTED);
  });

  it("keeps header names and removes bearer values", () => {
    const value = "opaqueValue1234567890";
    expect(redactSecrets(`curl -H "Authorization: Bearer ${value}" https://api.example.test`))
      .toBe(`curl -H "Authorization: Bearer ${REDACTED}" https://api.example.test`);
    expect(redactSecrets(`send bearer ${value} please`)).toBe(`send bearer ${REDACTED} please`);
  });

  it("removes a whole private key block, and the start of one cut off in a draft", () => {
    const result = redactSecrets(`before\n${PEM}\nafter`);
    expect(result).toBe(`before\n${REDACTED}\nafter`);
    expect(redactSecrets(`key:\n-----BEGIN OPENSSH PRIVATE KEY-----\n${"Q".repeat(40)}`)).toBe(`key:\n${REDACTED}`);
  });

  it("removes values in .env text and config, and keeps the names", () => {
    const env = ["DATABASE_PASSWORD=hunter2hunter2", "STRIPE_SECRET=abcdef123456", "API_KEY='zzzzzz999999'", "PORT=3000", "NODE_ENV=production"].join("\n");
    expect(redactSecrets(env)).toBe([`DATABASE_PASSWORD=${REDACTED}`, `STRIPE_SECRET=${REDACTED}`, `API_KEY='${REDACTED}'`, "PORT=3000", "NODE_ENV=production"].join("\n"));
    expect(redactSecrets(`{"client_secret": "abcdefghijkl"}`)).toBe(`{"client_secret": "${REDACTED}"}`);
  });

  it("removes passwords in URLs", () => {
    expect(redactSecrets("postgres://app:s3cretpass@db.internal:5432/app")).toBe(`postgres://app:${REDACTED}@db.internal:5432/app`);
  });

  it("leaves ordinary text alone and is safe to run twice", () => {
    const plain = "The token count went up. Run npm test, then read password.md.";
    expect(redactSecrets(plain)).toBe(plain);
    const once = redactSecrets(`${GITHUB} API_KEY=abcdef123456 ${PEM}`);
    expect(redactSecrets(once)).toBe(once);
  });
});

describe("completeWords", () => {
  it("holds back the last unfinished word", () => {
    expect(completeWords("one two thr")).toBe("one two ");
    expect(completeWords("one two\n")).toBe("one two\n");
    expect(completeWords("partial")).toBe("");
    expect(completeWords("")).toBe("");
  });

  it("never shows part of a secret while it streams", () => {
    const text = `Use ${GITHUB} and Authorization: Bearer ${fake("", 32, "z")} then postgres://u:${fake("", 12, "p")}@db done`;
    for (let end = 1; end <= text.length; end += 1) {
      const shown = redactSecrets(completeWords(text.slice(0, end)));
      expect(shown).not.toContain("ghp_");
      expect(shown).not.toMatch(/z{4}/);
      expect(shown).not.toMatch(/p{4}/);
    }
  });
});

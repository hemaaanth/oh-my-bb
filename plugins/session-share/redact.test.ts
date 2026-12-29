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

  it("removes whole quoted values, with spaces and punctuation", () => {
    const result = redactSecrets(`DB_PASSWORD="hunter two, ok!"\nAPI_KEY='a b;c'\nclientSecret: \x60x y\x60\nNAME="Pat Lee"`);
    expect(result).toBe(`DB_PASSWORD="${REDACTED}"\nAPI_KEY='${REDACTED}'\nclientSecret: \x60${REDACTED}\x60\nNAME="Pat Lee"`);
  });

  it("removes secret flag values in command lines", () => {
    const value = fake("v", 10, "q");
    for (const [command, kept] of [
      [`gh auth login --token ${value}`, "--token "],
      [`app --password "pass phrase ${value}"`, '--password "'],
      [`app --password '${value} x'`, "--password '"],
      [`curl --api-key ${value} api`, "--api-key "],
      [`curl --api-key=${value}`, "--api-key="],
      [`deploy --client-secret ${value}`, "--client-secret "],
      [`mysql -u root -p ${value} -h db`, "-p "],
      [`mysqldump -p${value} shop`, "-p"],
      [`curl --header "Authorization: Bearer ${value}" api`, "Bearer "],
      [`curl -H 'Authorization: token ${value}' api`, "token "],
    ]) {
      const result = redactSecrets(command);
      expect(result, command).not.toContain(value);
      expect(result, command).toContain(`${kept}${REDACTED}`);
    }
    // Other flags and other commands' -p stay as they are.
    for (const plain of ["mkdir -p src/app", "ssh -p 2222 host", "llm --max-tokens 4096", "git commit --author Pat", "mysql -u root -p -h db"]) {
      expect(redactSecrets(plain)).toBe(plain);
    }
  });

  it("removes a key body without its header, and keeps commit ids and single lines", () => {
    const body = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB+/x="];
    expect(redactSecrets(`Here:\n${body.join("\n")}\nDone.`)).toBe(`Here:\n${REDACTED}\n${REDACTED}\nDone.`);
    // In a diff, the marker stays.
    expect(redactSecrets(`@@ -0,0 +1,2 @@\n+${body[0]}\n+${body[1]}`)).toBe(`@@ -0,0 +1,2 @@\n+${REDACTED}\n+${REDACTED}`);
    const ids = `${"a1b2c3d4".repeat(5)}\n${"0f9e8d7c".repeat(5)}`;
    expect(redactSecrets(ids)).toBe(ids);
    expect(redactSecrets(`one line ${body[0]}\n${body[0]}`)).toContain(body[0]);
  });

  it("masks a quoted value up to its real closing quote, past escaped quotes", () => {
    expect(redactSecrets(String.raw`DB_PASSWORD="hunter \"two\" x!" next`)).toBe(`DB_PASSWORD="${REDACTED}" next`);
    expect(redactSecrets(String.raw`api_key: 'it\'s a b' ok`)).toBe(`api_key: '${REDACTED}' ok`);
    expect(redactSecrets(String.raw`run --password "a \"b\" c" -h db`)).toBe(`run --password "${REDACTED}" -h db`);
    expect(redactSecrets(String.raw`run --token='x \'y\'' now`)).toBe(`run --token='${REDACTED}' now`);
    // A value with no closing quote is masked to the end of its line.
    expect(redactSecrets(`SECRET_KEY="half a value\nnext line`)).toBe(`SECRET_KEY="${REDACTED}\nnext line`);
    expect(redactSecrets(`login --password 'half`)).toBe(`login --password '${REDACTED}`);
    expect(redactSecrets(`NAME="Pat \\"Lee\\"" API_TOKEN="a b"`)).toBe(`NAME="Pat \\"Lee\\"" API_TOKEN="${REDACTED}"`);
  });

  it("masks one long line of key material, and keeps commit ids and plain long words", () => {
    const line = "MIIEowIBAAKCAQEA7bq98s7Xl2mQ4vZpRj3nT6kLw9yHc0dFgUi5oPa1sBe8tN2r";
    expect(line.length).toBeGreaterThanOrEqual(60);
    expect(redactSecrets(line)).toBe(REDACTED);
    expect(redactSecrets(`+${line}`)).toBe(`+${REDACTED}`);
    const commit = "a1b2c3d4e5f6".repeat(6);
    expect(redactSecrets(commit)).toBe(commit);
    const lower = "abcdefghij0123456789".repeat(4);
    expect(redactSecrets(lower)).toBe(lower);
    // Under 60 characters, one line alone stays.
    expect(redactSecrets(line.slice(0, 50))).toBe(line.slice(0, 50));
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

  it("never shows part of a quoted secret or a quoted flag value while it streams", () => {
    const text = String.raw`Set DB_PASSWORD="hunter two \"quoted\" yes!" and run mysql --password 'zebra yak' -h db now `;
    for (let end = 1; end <= text.length; end += 1) {
      const shown = redactSecrets(completeWords(text.slice(0, end)));
      for (const leak of ["hunt", "two", "quot", "yes", "zeb", "yak"]) expect(shown, text.slice(0, end)).not.toContain(leak);
    }
    expect(redactSecrets(completeWords(text))).toBe(`Set DB_PASSWORD="${REDACTED}" and run mysql --password '${REDACTED}' -h db now `);
  });

  it("never shows a key body line while the key streams", () => {
    const line = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
    const text = `Key:\n${line}\n${line.replace("M", "N")}\n${line.replace("M", "O")}\nend `;
    for (let end = 1; end <= text.length; end += 1) {
      expect(redactSecrets(completeWords(text.slice(0, end)))).not.toMatch(/IIEvQIBAD/);
    }
    expect(redactSecrets(completeWords(text))).toBe(`Key:\n${REDACTED}\n${REDACTED}\n${REDACTED}\nend `);
  });
});

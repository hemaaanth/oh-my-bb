// Local upstreams: subscriptions that only a signed-in local CLI can reach.
// Each one is a Responses-compatible key account whose base URL and key are
// fixed markers. The hub asks this table for the account's transport instead
// of comparing base URLs itself. Add a new local upstream here, not in hub.ts.
import type { Account, AccountSecret } from "../contracts.js";
import { CURSOR_COMPOSER_CREDENTIAL, CURSOR_COMPOSER_URL, cursorComposerResponse } from "./cursor-composer.js";
import { GROK_BUILD_CREDENTIAL, GROK_BUILD_URL, grokBuildHeaders } from "./grok-build.js";

export interface LocalSend {
  headers: Headers;
  body: ArrayBuffer;
  signal: AbortSignal;
  fetch: typeof fetch;
}

export interface LocalUpstream {
  name: string;
  baseUrl: string;
  credential: string;
  /** Only `POST ${baseUrl}/responses` reaches `send`. */
  send(request: LocalSend): Promise<Response>;
}

export const localUpstreams: readonly LocalUpstream[] = [
  {
    name: "Cursor Composer",
    baseUrl: CURSOR_COMPOSER_URL,
    credential: CURSOR_COMPOSER_CREDENTIAL,
    send: ({ body, signal }) => cursorComposerResponse(new Uint8Array(body), signal),
  },
  {
    name: "Grok Build",
    baseUrl: GROK_BUILD_URL,
    credential: GROK_BUILD_CREDENTIAL,
    async send({ headers, body, signal, fetch }) {
      for (const [name, value] of Object.entries(await grokBuildHeaders())) headers.set(name, value);
      signal.throwIfAborted();
      return fetch(`${GROK_BUILD_URL}/responses`, { method: "POST", redirect: "error", headers, body, signal });
    },
  },
];

export function localUpstream(account: Account, secret: AccountSecret): LocalUpstream | null {
  if (secret.kind !== "api-key") return null;
  return localUpstreams.find((local) => account.baseUrl === local.baseUrl && secret.apiKey === local.credential) ?? null;
}

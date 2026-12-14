import type { ComponentType } from "react";
import { experimental_lazy } from "@get-bb/plugin-sdk/app";

/**
 * Defer a component's module until it first renders via BB's
 * `experimental_lazy` chunk loader.
 */
export function deferred<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
): ComponentType<Props> {
  return experimental_lazy(async () => ({ default: await load() }));
}

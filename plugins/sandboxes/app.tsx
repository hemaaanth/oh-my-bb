import { SandboxSizeOptions } from "./components/sandbox-size-options.js";
import { SandboxDesktopDirective } from "./components/sandbox-desktop.js";
import {
  definePluginApp,
  experimental_lazy,
  experimental_THREAD_INFO_ROW_GROUPS,
  experimental_THREAD_INFO_SECTION_GROUPS,
  type PluginMachineProviderInputsProps,
} from "@get-bb/plugin-sdk/app";
import { Select, SelectTrigger } from "./components/ui/select";
import { Icon } from "./components/ui/icon";
import { sandboxProviderValues, type SandboxProvider } from "./src/backend.js";

const LazyPreferencesSettings = experimental_lazy(() =>
  import("./components/sandbox-settings.js").then((mod) => ({ default: mod.SandboxPreferencesSettings })),
);
const LazyIntegrationSettings = experimental_lazy(() =>
  import("./components/sandbox-settings.js").then((mod) => ({ default: mod.SandboxIntegrationSettings })),
);
const LazyProviderSettings = experimental_lazy(() =>
  import("./components/sandbox-settings-sections.js").then((mod) => ({ default: mod.ProviderSettings })),
);
const LazyRuntimeSettings = experimental_lazy(() =>
  import("./components/sandbox-settings-sections.js").then((mod) => ({ default: mod.RuntimeSettings })),
);
const LazyMoreSettings = experimental_lazy(() =>
  import("./components/sandbox-settings-sections.js").then((mod) => ({ default: mod.MoreSettings })),
);
const LazySandboxInfoSection = experimental_lazy(() =>
  import("./components/sandbox-info-section.js").then((mod) => ({ default: mod.SandboxInfoSection })),
);
const LazySandboxContextCardRow = experimental_lazy(
  () => import("./components/sandbox-context-row.js"),
);

/** Machine size (S/M/L/XL) picker shown in the native New Thread composer. */
const SIZE_DEFAULT = "__default__";
function SandboxSizeInputs({ value, onChange, provider }: PluginMachineProviderInputsProps & { provider: SandboxProvider }) {
  const current =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? ((value as { size?: unknown }).size ?? null)
      : null;
  const selected = typeof current === "string" ? current : SIZE_DEFAULT;
  return (
    <Select
      value={selected}
      onValueChange={(next) => {
        onChange(
          next === SIZE_DEFAULT
            ? { status: "ready", value: {} }
            : { status: "ready", value: { size: next } },
        );
      }}
    >
      <SelectTrigger
        aria-label="Machine size"
        className="h-auto w-auto gap-1 rounded-md border-0 bg-transparent px-1.5 py-1 text-sm font-normal text-muted-foreground shadow-none hover:bg-state-hover hover:text-foreground focus:ring-0"
      >
        <div className="inline-flex items-center gap-1.5">
          <Icon name="Cpu" className="size-3.5 shrink-0" />
          {selected === SIZE_DEFAULT ? "Default size" : `Size ${selected}`}
        </div>
      </SelectTrigger>
      <SandboxSizeOptions projectDefault provider={provider} />
    </Select>
  );
}

export default definePluginApp((app) => {
  for (const [id, component] of [
    ["preferences", LazyPreferencesSettings], ["providers", LazyProviderSettings],
    ["runtime-images", LazyRuntimeSettings], ["more", LazyMoreSettings], ["oh-my-bb", LazyIntegrationSettings],
  ] as const) app.slots.settingsSection({ id, component });
  app.slots.experimental_threadInfoSection({
    id: "sandbox",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: -10,
    component: LazySandboxInfoSection,
  });
  app.slots.experimental_threadContextCardRow({
    id: "sandbox",
    group: experimental_THREAD_INFO_ROW_GROUPS.environment,
    order: 10,
    component: LazySandboxContextCardRow,
  });
  app.slots.messageDirective({ id: "sandbox-desktop", component: SandboxDesktopDirective });
  // Manual size override in the composer for every sandbox provider. Leaving it
  // on "Project default" applies the project's pinned size (resolved server-side).
  for (const provider of sandboxProviderValues) {
    app.slots.experimental_machineProviderInputs({
      machineProviderId: `sandbox-${provider}`,
      component: props => <SandboxSizeInputs {...props} provider={provider} />,
    });
  }
});

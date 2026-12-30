import type { ReactNode } from "react";
import { cn } from "../../lib/utils";

export function SettingsSection({
  children,
  title,
  bodyClassName,
}: {
  children: ReactNode;
  title: string;
  bodyClassName?: string;
}) {
  return (
    <section
      data-settings-anchor={title}
      className="@container/settings scroll-mt-4 space-y-3"
    >
      <div className="flex flex-col gap-3 @min-[36rem]/settings:flex-row @min-[36rem]/settings:justify-between @min-[36rem]/settings:gap-4 @min-[36rem]/settings:items-center">
        <div className="min-w-0">
          <h2 className="min-w-0 text-sm font-semibold text-foreground">
            {title}
          </h2>
        </div>
      </div>
      <div className={cn("rounded-lg border border-border bg-card px-4 py-3.5", bodyClassName)}>{children}</div>
    </section>
  );
}

export function SettingsListRows({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div
      role="list"
      aria-label={label}
      className="@container/settings-list divide-y divide-border"
    >
      {children}
    </div>
  );
}

export function SettingsListMessage({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="py-2.5 text-sm text-subtle-foreground first:pt-0 last:pb-0">
      {children}
    </p>
  );
}

function SettingsBadge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 whitespace-nowrap rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 text-2xs leading-none text-subtle-foreground">
      {children}
    </span>
  );
}

export function SettingsListItem({
  title,
  badge,
  meta,
  description,
  control,
}: {
  title: ReactNode;
  badge: string;
  meta: readonly (ReactNode | null | false)[];
  description: ReactNode;
  control: ReactNode;
}) {
  const visibleMeta = meta.filter(
    (item): item is Exclude<typeof item, null | false> =>
      item !== null && item !== false,
  );
  return (
    <div role="listitem" className="py-2.5 text-sm first:pt-0 last:pb-0">
      <div className="grid grid-cols-[minmax(0,1fr)] items-center gap-x-3 @min-[30rem]/settings-list:grid-cols-[minmax(0,1fr)_auto] has-[>[data-settings-control]_:is([role=switch],[role=combobox],[aria-haspopup=menu])]:grid-cols-[minmax(0,1fr)_auto]">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 break-words">
          <span className="font-medium text-foreground">{title}</span>
          <SettingsBadge>{badge}</SettingsBadge>
          {visibleMeta.map((item, index) => (
            <SettingsBadge key={index}>{item}</SettingsBadge>
          ))}
        </div>
        <div className="col-start-1 min-w-0">
          <div className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
            {description}
          </div>
        </div>
        <div
          data-settings-control=""
          className="col-start-1 mt-2 flex items-center gap-2 justify-self-start @min-[30rem]/settings-list:col-start-2 @min-[30rem]/settings-list:row-start-1 @min-[30rem]/settings-list:mt-0 @min-[30rem]/settings-list:justify-self-end has-[[role=switch],[role=combobox],[aria-haspopup=menu]]:col-start-2 has-[[role=switch],[role=combobox],[aria-haspopup=menu]]:row-start-1 has-[[role=switch],[role=combobox],[aria-haspopup=menu]]:mt-0 has-[[role=switch],[role=combobox],[aria-haspopup=menu]]:justify-self-end"
        >
          {control}
        </div>
      </div>
    </div>
  );
}

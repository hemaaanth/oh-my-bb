import { experimental_Icon as HostIcon, type ExperimentalIconProps } from "@get-bb/plugin-sdk/app";

export type IconName = "session-share/share" | "Check" | "ChevronDown" | "ChevronRight" | "CircleX" | "Copy" | "ExternalLink" | "Info" | "Loading" | "Plus" | "RotateCcw" | "Trash2";
export type IconProps = Omit<ExperimentalIconProps, "name"> & { name: IconName };
export function Icon({ name, ...props }: IconProps) {
  return <HostIcon aria-hidden={props["aria-label"] ? undefined : true} {...props} name={name} />;
}

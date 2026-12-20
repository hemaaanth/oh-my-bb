import { experimental_Icon as HostIcon } from "@get-bb/plugin-sdk/app";
import type { ComponentProps } from "react";

// Resolve through BB so app-wide icon overrides also apply to this plugin.
const ICON_MAP = {
  AlertCircle: "AlertCircle",
  Ando: "ando/ando",
  ArrowUpRight: "ArrowUpRight",
  Check: "Check",
  ChevronDown: "ChevronDown",
  ChevronRight: "ChevronRight",
  ChevronUp: "ChevronUp",
  Clock: "Clock",
  EditFile: "EditFile",
  ExternalLink: "ExternalLink",
  FileText: "FileText",
  Layers: "Layers",
  Mail: "Mail",
  MessageSquare: "MessageSquare",
  Paperclip: "Paperclip",
  Plus: "Plus",
  Sent: "Sent",
  Settings: "Settings",
} as const;

export type IconName = keyof typeof ICON_MAP;
export const ICON_NAMES = Object.keys(ICON_MAP) as readonly IconName[];
export type IconProps = Omit<ComponentProps<typeof HostIcon>, "name"> & { name: IconName };

export function Icon({ name, ...props }: IconProps) {
  return <HostIcon {...props} name={ICON_MAP[name]} />;
}

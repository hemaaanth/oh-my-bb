import { useState } from "react";
import {
  experimental_lazy,
  type ExperimentalThreadActionTabProps,
} from "@get-bb/plugin-sdk/app";
import { SetupGuide } from "./settings";

const LazyPinpointPanel = experimental_lazy(() =>
  import("./panel").then((module) => ({ default: module.PinpointPanel })),
);

export default function PinpointPanelEntry(props: ExperimentalThreadActionTabProps) {
  const [setupOpen, setSetupOpen] = useState(false);
  return (
    <>
      <LazyPinpointPanel {...props} onOpenSetup={() => setSetupOpen(true)} />
      <SetupGuide open={setupOpen} onOpenChange={setSetupOpen} />
    </>
  );
}

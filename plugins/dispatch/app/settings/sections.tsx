// BB owns Configuration and secret storage. Preferences starts the ordinary
// controls below that native form without duplicating or moving credentials.
import { UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { NAV_PANEL } from "../ids.js";
import { AdvancedSection } from "./advanced.js";
import { AgentSection } from "./agent.js";
import { AppearanceSection } from "./appearance.js";
import { CallsSection, MobileSection } from "./calls.js";
import { ReadinessSection } from "./readiness.js";
import { ToolsSection } from "./tools.js";
import { Button } from "../components/ui/button";
import { useSetupStatus } from "./data.js";
import { Group, Note, Row, SettingsSection } from "./layout.js";

export function ReadinessSettingsSection() {
  return (
    <SettingsSection title="Preferences">
      <Note>Voice, appearance and calls.</Note>
      <ReadinessSection />
    </SettingsSection>
  );
}

export function AdvancedSettingsSection() {
  return (
    <SettingsSection title="Advanced">
      <AdvancedSection />
    </SettingsSection>
  );
}

export function MoreSection() {
  const navigate = useBbNavigate();
  return (
    <SettingsSection title="More">
      <Group>
        <Row label="Setup guide" help="In-app voice and phone setup.">
          <Button variant="outline" size="sm" onClick={() => navigate.toPluginPanel(NAV_PANEL.path, { subPath: "setup" })}>Open setup guide</Button>
        </Row>
      </Group>
    </SettingsSection>
  );
}

export function IntegrationsSection() {
  const { status } = useSetupStatus();
  if (status?.phone.webhooksPlugin !== "present") return null;
  return (
    <SettingsSection title="Oh My BB">
      <Group>
        <Row label="Webhooks" help="Enable or disable phone events in Webhooks.">
          <Button variant="outline" size="sm" asChild>
            <UrlLink href="/settings/plugins/webhooks">Manage in Webhooks</UrlLink>
          </Button>
        </Row>
      </Group>
    </SettingsSection>
  );
}

export {
  AgentSection,
  AppearanceSection,
  CallsSection,
  MobileSection,
  ToolsSection,
};
